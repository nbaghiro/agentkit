import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { memoryTools, memorySettings, resources } from "../storage/data.ts";
import {
    clip,
    decide,
    view,
    type Call,
    type Duration,
    type Effect,
    type Level,
    type Policy,
    type Rule,
} from "./engine.ts";
import { AgentkitError, describeIssues, log, toIssues, unreachable } from "./errors.ts";
import { clean, toJson } from "./json.ts";
import type { Agent, Decision, GuardrailHooks, RuntimeConfig, Tool } from "../runtime.ts";
import {
    newWaitId,
    type EventData,
    type Result,
    type RunRecord,
    type Wait,
    type Store,
} from "../storage/store.ts";
import type { Json } from "../channels/channel.ts";
import type { Resolution } from "../clients.ts";
import { BUILT_INS, type Widget } from "../channels/widgets.ts";
type AnyAgent = Agent<unknown>;
type Shared = {
    config: RuntimeConfig;
    store: Store;
    widgets: Map<string, Widget<unknown>>;
    save: (store: Store, root: RunRecord) => Promise<void>;
};
export class ToolError extends Error {}
const UNITS = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
/** Checks a duration that comes from data, such as a stored agent's limits, and types it. */
export function parseDuration(value: string): Duration {
    duration(value, Infinity, "duration");
    return value as Duration;
}
export function duration(value: string, max = 2147483647, field = "duration") {
    const parsed = /^(\d+)(ms|s|m|h|d)$/.exec(value);
    if (!parsed)
        throw new AgentkitError(
            "invalid_config",
            `Invalid duration for ${field}: ${JSON.stringify(value)} (use a number and ms, s, m, h or d)`,
        );
    const unit = parsed[2] as keyof typeof UNITS;
    const ms = Number(parsed[1]) * UNITS[unit];
    if (ms < 1 || ms > max)
        throw new AgentkitError(
            "invalid_config",
            `Duration out of range for ${field}: ${JSON.stringify(value)}`,
        );
    return ms;
}
// Sleeps and wait expiry may run for years; Node timers can't, so they're re-armed in pieces.
export const LONG = 10 * 365 * 86400000;
export const waitTime = (policy: Policy | undefined) =>
    duration(policy?.waitsExpire ?? "1h", LONG, "policy.waitsExpire");
type ToolOwner = Pick<AnyAgent, "tools" | "plugins" | "guardrails"> & {
    ancestors?: AnyAgent[];
    memory?: AnyAgent["memory"];
    name?: string;
};
export function plugins(shared: Shared, a: ToolOwner) {
    return [...(shared.config.plugins ?? []), ...(a.plugins ?? [])];
}
export function tools(shared: Shared, a: ToolOwner) {
    const builtins =
        a.memory && a.name
            ? memoryTools(shared.store, a.name, memorySettings(a.memory), shared.config.authorize)
            : [];
    return [...(a.tools ?? []), ...plugins(shared, a).flatMap((p) => p.tools ?? []), ...builtins];
}
function abortReason(signal: AbortSignal): Error {
    const reason: unknown = signal.reason;
    return reason instanceof Error ? reason : new Error("Aborted");
}
function reasonText(value: unknown): string {
    if (value === undefined || value === null) return "Declined";
    return typeof value === "string" ? value : JSON.stringify(value);
}
// Rejects as soon as the signal aborts. Work that ignores its signal keeps running; `late`
// hears when it settles anyway.
export function bounded<T>(
    signal: AbortSignal,
    operation: () => Promise<T>,
    late?: (error?: unknown) => void,
): Promise<T> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        let stopped = false;
        const stop = () => {
            stopped = true;
            reject(abortReason(signal));
        };
        signal.addEventListener("abort", stop, { once: true });
        const work = Promise.resolve().then(() => {
            signal.throwIfAborted();
            return operation();
        });
        work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
        work.then(
            () => stopped && late?.(),
            (error: unknown) => stopped && late?.(error),
        );
    });
}
// A widget event for a value, after the widget's own check. A value that fails it is left out.
export function shows(
    shared: Shared,
    w: Widget<unknown>,
    value: unknown,
): Extract<EventData, { type: "widget" }> | undefined {
    const known = shared.widgets.get(w.name);
    if (Object.hasOwn(BUILT_INS, w.name) || (known && known !== w)) {
        log(shared, "warn", "Two widgets share a name; not shown", { widget: w.name });
        return undefined;
    }
    shared.widgets.set(w.name, w);
    let data = value;
    if (w.data) {
        const checked = w.data["~standard"].validate(value);
        if (checked instanceof Promise || checked.issues) {
            log(
                shared,
                "warn",
                "Widget data failed its check, or checks asynchronously; not shown",
                {
                    widget: w.name,
                },
            );
            return undefined;
        }
        data = checked.value;
    }
    try {
        const json = toJson(clean(data) ?? null, "Widget data") as Json;
        return { type: "widget", name: w.name, data: json };
    } catch (error) {
        log(shared, "warn", "Widget data isn't JSON; not shown", { widget: w.name, err: error });
        return undefined;
    }
}
export type Emit = (data: EventData) => void;
export type Finish = Result["status"];
export type ToolOutcome =
    { type: "toolDone"; value: unknown; output: string; error: boolean } | { type: "waiting" };
export function guards(shared: Shared, a: ToolOwner): GuardrailHooks[] {
    return [
        typeof a.guardrails === "object" ? a.guardrails : undefined,
        ...plugins(shared, a).map((p) => p.guardrails),
    ].filter((g): g is GuardrailHooks => !!g);
}
function levelFor(a: ToolOwner, name: string, effect: Effect): Level | Rule {
    if (typeof a.guardrails === "string") return a.guardrails;
    const rules = a.guardrails?.tools;
    const rule = rules && Object.hasOwn(rules, name) ? rules[name] : undefined;
    return rule ?? (effect === "read" ? "allow" : "ask");
}
const levels: unknown[] = ["allow", "ask", "block"];
export function checkGuardrails(value: unknown, owner: string) {
    const keys = (v: object, allowed: string[]) => Object.keys(v).every((k) => allowed.includes(k));
    const fail = () => {
        throw new AgentkitError("invalid_config", `Invalid guardrails in agent "${owner}"`);
    };
    if (value === undefined || value === "allow" || value === "ask") return;
    if (!value || typeof value !== "object") return fail();
    if (!keys(value, ["tools", "beforeTool", "afterTool", "beforeReply"])) return fail();
    const g = value as Record<string, unknown>;
    for (const hook of ["beforeTool", "afterTool", "beforeReply"])
        if (g[hook] !== undefined && typeof g[hook] !== "function") return fail();
    if (g.tools === undefined) return;
    if (!g.tools || typeof g.tools !== "object") return fail();
    for (const rule of Object.values(g.tools)) {
        if (levels.includes(rule)) continue;
        if (!rule || typeof rule !== "object" || !keys(rule as object, ["askAbove", "approvers"]))
            return fail();
        const { askAbove, approvers } = rule as Rule;
        if (approvers !== undefined && (typeof approvers !== "string" || !approvers.trim()))
            throw new AgentkitError(
                "invalid_config",
                `Invalid reviewer label in agent "${owner}" guardrails`,
            );
        if (
            askAbove !== undefined &&
            (!askAbove ||
                typeof askAbove !== "object" ||
                Object.values(askAbove).some((n) => typeof n !== "number" || !Number.isFinite(n)))
        )
            return fail();
    }
}
const ACTIONS: unknown[] = ["allow", "ask", "block", "change"];
const HOOK_TIME = 60_000;
// Runs a host hook until it settles, the run's signal aborts or HOOK_TIME passes. Only the run's
// own abort is rethrown as such; a hook that runs out of time fails like one that throws.
export function hooked<T>(
    signal: AbortSignal,
    fn: (signal: AbortSignal) => T | Promise<T>,
): Promise<T> {
    const time = new AbortController();
    const timer = setTimeout(
        () => time.abort(new AgentkitError("unavailable", "Hook timed out")),
        HOOK_TIME,
    );
    const limit = AbortSignal.any([signal, time.signal]);
    return bounded(limit, async () => fn(limit))
        .catch((error: unknown) => {
            signal.throwIfAborted();
            throw limit.aborted ? new AgentkitError("unavailable", "Hook timed out") : error;
        })
        .finally(() => clearTimeout(timer));
}
// Decision hooks fail closed: one that throws, runs out of time or returns something unknown
// becomes "ask". A run that stops while a hook runs stops.
export async function decision<T>(
    shared: Shared,
    r: RunRecord,
    signal: AbortSignal,
    stage: string,
    name: string,
    hook: (context: { signal: AbortSignal }) => Decision<T> | Promise<Decision<T>>,
): Promise<Decision<T>> {
    try {
        const result = await hooked(signal, (inner) => hook({ signal: inner }));
        if (result && typeof result === "object" && ACTIONS.includes(result.action)) return result;
        throw new AgentkitError("invalid_config", `${stage} hook returned no decision`);
    } catch (error) {
        signal.throwIfAborted();
        log(shared, "error", `${stage} hook failed; asking for review instead`, {
            run: r.id,
            name,
            err: error,
        });
        return { action: "ask" };
    }
}
const hooksOf = (shared: Shared, a: ToolOwner) => [
    ...guards(shared, a),
    ...(a.ancestors ?? []).flatMap((p) => [
        typeof p.guardrails === "object" ? p.guardrails : {},
        ...(p.plugins ?? []).map((x) => x.guardrails ?? {}),
    ]),
];
// Subagent and handoff tools run unless guardrails name them or company policy covers their
// effect: "read" for a subagent, whose own tools are checked as it calls them, and "send" for a
// handoff to a person.
export async function checkDelegation(
    shared: Shared,
    a: ToolOwner,
    r: RunRecord,
    call: Call,
    effectOf: (input: unknown) => Effect,
    emit: Emit,
    announce: (input?: unknown) => void,
    signal: AbortSignal,
    settled?: Wait,
): Promise<{ type: "run"; input: unknown } | ToolOutcome> {
    const { name, id: callId } = call;
    const fail = (output: string): ToolOutcome => {
        announce();
        return { type: "toolDone", error: true, value: null, output };
    };
    if (settled?.status === "approved") return { type: "run", input: settled.input };
    if (settled?.status === "declined") return fail(reasonText(settled.answer?.value));
    if (settled) return fail("Wait expired");
    const levelOf = (owner: ToolOwner): Level | Rule => {
        if (typeof owner.guardrails === "string") return owner.guardrails;
        const rules = owner.guardrails?.tools;
        return (rules && Object.hasOwn(rules, name) ? rules[name] : undefined) ?? "allow";
    };
    const policy = shared.config.policy?.(view(r.scope)) ?? {};
    const hooks = hooksOf(shared, a);
    let input = call.input,
        review = false,
        approvers: string | undefined;
    for (let i = 0; ; i++) {
        if (i > 3) return fail("Too many input changes");
        const effect = effectOf(input);
        for (const owner of [a, ...(a.ancestors ?? [])]) {
            const gate = decide({ ...call, input }, effect, levelOf(owner), policy);
            if (gate.action === "block") {
                emit({ type: "check", stage: "beforeTool", name, decision: "block" });
                return fail(
                    policy.block?.includes(effect)
                        ? "Blocked by policy"
                        : owner === a
                          ? "Blocked by guardrails"
                          : "Blocked by parent",
                );
            }
            if (gate.action === "ask") {
                if (gate.approvers && approvers && approvers !== gate.approvers)
                    return fail("Conflicting reviewers");
                approvers ??= gate.approvers;
                review = true;
            }
        }
        let changed = false;
        for (const { beforeTool } of hooks) {
            if (!beforeTool) continue;
            const result = await decision(shared, r, signal, "beforeTool", name, (ctx) =>
                beforeTool(structuredClone({ ...call, input }), view(r.scope), ctx),
            );
            if (result.action === "block") {
                emit({
                    type: "check",
                    stage: "beforeTool",
                    name,
                    decision: "block",
                    reason: result.reason,
                });
                return fail(result.reason);
            }
            if (result.action === "change") {
                if (isDeepStrictEqual(result.value, input)) continue;
                input = result.value;
                changed = true;
                break;
            }
            review ||= result.action === "ask";
        }
        if (!changed) break;
    }
    announce(input);
    if (!review) {
        emit({ type: "check", stage: "beforeTool", name, decision: "allow" });
        return { type: "run", input };
    }
    emit({ type: "check", stage: "beforeTool", name, decision: "ask" });
    r.waits.push({
        id: newWaitId(),
        run: r.id,
        workspace: r.scope.workspace,
        askedBy: r.scope.user,
        callId,
        kind: "approval",
        tool: name,
        effect: effectOf(input),
        input: toJson(input, `Input of "${name}"`),
        status: "open",
        ...(approvers ? { approvers } : {}),
        expires: new Date(Date.now() + waitTime(policy)).toISOString(),
    });
    return { type: "waiting" };
}
const PROGRESS = { count: 100, every: 100, chars: 4096 };
export async function processCall(
    shared: Shared,
    a: ToolOwner,
    r: RunRecord,
    original: Call,
    signal: AbortSignal,
    emit: Emit,
    settled?: Wait,
    root: RunRecord = r,
    receipt?: Exclude<Resolution, { retry: true }>,
): Promise<ToolOutcome> {
    const { scope } = r;
    const t = tools(shared, a).find((t) => t.name === original.name);
    const callId = r.id + ":" + r.state.steps + ":" + original.id;
    const name = original.name;
    // The call event carries the input the checks let through, not what the model first sent.
    // A resumed call announced itself before its wait.
    let announced = !!settled || !!receipt || !!r.workflow?.receipt;
    const announce = (input?: unknown) => {
        if (announced) return;
        announced = true;
        emit({ type: "call", callId, name, input });
    };
    // How long the tool itself ran, for the result event.
    let ms = 0;
    // Events and the run's checkpoint hold what the model sees (`toModel`), not the raw output.
    const finish = (output: unknown, error = false): ToolOutcome => {
        announce();
        let shown = output,
            text: string;
        try {
            if (!error && !r.workflow) {
                if (r.reviewed?.callId === callId) shown = r.reviewed.shown;
                else if (t?.toModel) shown = t.toModel(output);
            }
            shown = clean(shown);
            text = typeof shown === "string" ? shown : (JSON.stringify(shown) ?? "null");
        } catch (failure) {
            log(shared, "warn", "Tool output could not be sent to the model", {
                run: r.id,
                tool: name,
                callId,
                err: failure,
            });
            return finish("Tool failed", true);
        }
        emit({ type: "result", callId, output: shown, error, ms });
        const showing =
            !error && !r.workflow && t?.show ? shows(shared, t.show, output) : undefined;
        if (showing) emit({ ...showing, callId });
        return { type: "toolDone", value: output, output: clip(text), error };
    };
    if (settled && (settled.callId !== callId || settled.tool !== name))
        throw new AgentkitError("replay_mismatch", `Checkpoint for call "${callId}" changed`);
    if (settled?.review === "output" && settled.status !== "approved") delete r.reviewed;
    if (settled?.status === "declined") return finish(settled.answer?.value ?? "Declined", true);
    if (settled?.review === "output" && settled.status === "approved") {
        if (!t || (!r.workflow && r.reviewed?.callId !== callId && !t.toModel))
            throw new AgentkitError("replay_mismatch", "Reviewed tool output is unavailable");
        const result = finish(settled.input);
        delete r.reviewed;
        return result;
    }
    if (settled?.status === "expired") return finish("Wait expired", true);
    if (settled?.kind === "question") return finish(settled.answer?.value ?? null);
    const policy = shared.config.policy?.(view(scope)) ?? {};
    const effect = t?.effect ?? "write";
    function pause(
        kind: Wait["kind"],
        input: unknown,
        approvers?: string,
        review?: "output",
    ): ToolOutcome {
        const base = {
            id: newWaitId(),
            run: r.id,
            workspace: scope.workspace,
            askedBy: scope.user,
            callId,
            tool: name,
            effect,
            // Output under review already exists, so it is cleaned rather than refused.
            input: review === "output" ? clean(input) : toJson(input, `Input of tool "${name}"`),
            status: "open" as const,
            expires: new Date(Date.now() + waitTime(policy)).toISOString(),
        };
        switch (kind) {
            case "approval":
                r.waits.push({
                    ...base,
                    kind,
                    ...(approvers ? { approvers } : {}),
                    ...(review ? { review } : {}),
                    ...(t?.connection ? { connection: t.connection } : {}),
                });
                break;
            case "question":
            case "connection":
                r.waits.push({ ...base, kind });
                break;
            default:
                return unreachable(kind, "wait kind");
        }
        return { type: "waiting" };
    }
    if (
        !settled &&
        r.waits.some((w) => w.callId === callId && w.review === "output" && w.status === "open")
    )
        return { type: "waiting" };
    if (!t) return finish("Unknown tool", true);
    let input = original.input;
    const checks = hooksOf(shared, a);
    const rule = levelFor(a, name, effect);
    let requiresReview = false,
        forced = false;
    let approvers = typeof rule === "string" ? undefined : rule.approvers;
    const complete = async (output: unknown): Promise<ToolOutcome> => {
        if (t.output) {
            const parsed = await t.output["~standard"].validate(output);
            if (parsed.issues) {
                log(shared, "warn", "Tool output failed its schema", {
                    run: r.id,
                    tool: name,
                    callId,
                    issues: toIssues(parsed.issues),
                });
                return finish("Invalid tool output", true);
            }
            output = parsed.value;
        }
        let review = false;
        for (const { afterTool } of checks) {
            if (!afterTool) continue;
            const current = output;
            const checked = await decision(shared, r, signal, "afterTool", name, (ctx) =>
                afterTool(structuredClone(current), view(scope), ctx),
            );
            if (checked.action === "block") {
                emit({
                    type: "check",
                    stage: "afterTool",
                    name,
                    decision: "block",
                    reason: checked.reason,
                });
                return finish(checked.reason, true);
            }
            if (checked.action === "change") output = checked.value;
            review ||= checked.action === "ask";
        }
        if (review) {
            if (!r.workflow) {
                try {
                    const shown = t.toModel ? t.toModel(structuredClone(output)) : output;
                    r.reviewed = { callId, shown: clean(shown) ?? null };
                } catch {
                    return finish("Tool failed", true);
                }
            }
            emit({ type: "check", stage: "afterTool", name, decision: "ask" });
            delete root.dispatching;
            return pause("approval", output, approvers, "output");
        }
        if (
            (name === "add_memory" || name === "delete_memory") &&
            output &&
            typeof output === "object" &&
            "id" in output
        )
            emit({
                type: "memory",
                action: name === "add_memory" ? "add" : "delete",
                id: String(output.id),
            });
        return finish(output);
    };
    if (r.workflow?.receipt) {
        if (r.workflow.receipt.id !== callId)
            throw new AgentkitError("replay_mismatch", "Reconciled tool changed");
        receipt = r.workflow.receipt;
        delete r.workflow.receipt;
    }
    if (receipt) {
        for (const parent of a.ancestors ?? []) {
            const parentRule = levelFor(parent, name, effect);
            if (typeof parentRule !== "string") approvers ??= parentRule.approvers;
        }
        return "error" in receipt ? finish(receipt.error, true) : complete(receipt.output);
    }
    // Shared memories reach every person's prompt, so the model writes one only after a person
    // says yes, unless guardrails name the tool. The blanket "allow" isn't enough.
    const mode = memorySettings(a.memory).memories;
    const rules = typeof a.guardrails === "object" ? a.guardrails.tools : undefined;
    if (
        name === "add_memory" &&
        typeof mode === "object" &&
        mode.tools &&
        mode.per !== "user" &&
        !(rules && Object.hasOwn(rules, name))
    )
        requiresReview = forced = true;
    const validate = (value: unknown) => t.input["~standard"].validate(structuredClone(value));
    for (let i = 0; ; i++) {
        if (i > 3) return finish("Too many input changes", true);
        const parsed = await validate(input);
        if (parsed.issues)
            return finish("Invalid tool input: " + describeIssues(toIssues(parsed.issues)), true);
        input = parsed.value;
        const call = { ...original, input };
        const level = decide(call, effect, rule, policy);
        if (level.action === "block") {
            emit({ type: "check", stage: "beforeTool", name, decision: "block" });
            return finish(
                policy.block?.includes(effect) ? "Blocked by policy" : "Blocked by guardrails",
                true,
            );
        }
        requiresReview ||= level.action === "ask";
        for (const owner of a.ancestors ?? []) {
            const gate = decide(call, effect, levelFor(owner, name, effect), policy);
            if (gate.action === "block") return finish("Blocked by parent", true);
            if (gate.action === "ask") {
                if (gate.approvers && approvers && approvers !== gate.approvers)
                    return finish("Conflicting reviewers", true);
                approvers ??= gate.approvers;
                requiresReview = true;
            }
        }
        let changed = false;
        for (const { beforeTool } of checks) {
            if (!beforeTool) continue;
            const result = await decision(shared, r, signal, "beforeTool", name, (ctx) =>
                beforeTool(structuredClone(call), view(scope), ctx),
            );
            if (result.action === "block") {
                emit({
                    type: "check",
                    stage: "beforeTool",
                    name,
                    decision: "block",
                    reason: result.reason,
                });
                return finish(result.reason, true);
            }
            if (result.action === "change") {
                // A change to the value the call already has settles, so idempotent rewrites
                // (redaction, normalising) don't loop.
                const next = await validate(result.value);
                if (!next.issues && isDeepStrictEqual(next.value, input)) continue;
                input = result.value;
                changed = true;
                break;
            }
            if (result.action !== "allow") requiresReview = forced = true;
        }
        if (!changed) break;
    }
    announce(input);
    let credential: unknown;
    if (t.connection) {
        try {
            const provider = t.connection;
            credential = await hooked(signal, () =>
                shared.config.credentials?.(provider, view(scope), {
                    audience: r.audience ?? "private",
                    ...(r.thread ? { thread: r.thread } : {}),
                }),
            );
        } catch (error) {
            signal.throwIfAborted();
            log(shared, "error", "credentials failed", { run: r.id, tool: name, err: error });
            return finish("Connection unavailable", true);
        }
        if (credential == null) return pause("connection", input);
    }
    if (t === askUser) return pause("question", input);
    const approved =
        settled?.kind === "approval" &&
        settled.status === "approved" &&
        settled.effect === effect &&
        settled.tool === name &&
        settled.approvers === approvers &&
        settled.connection === t.connection &&
        settled.answer?.value === undefined &&
        isDeepStrictEqual(toJson(input, `Input of tool "${name}"`), settled.input);
    const grantable =
        typeof rule === "string" &&
        !forced &&
        !approvers &&
        !policy.ask?.includes(effect) &&
        !r.parent &&
        !!scope.user &&
        r.context === undefined &&
        !r.workflow;
    const { permission } = resources(shared.store, scope, undefined, shared.config.app);
    const grantExpiry = duration(policy.grantsExpire ?? "30d", Infinity, "policy.grantsExpire");
    if (approved && settled.remember && grantable)
        await permission(r, name, effect, input, t.connection, grantExpiry);
    if (
        requiresReview &&
        !approved &&
        !(grantable && (await permission(r, name, effect, input, t.connection)))
    ) {
        emit({ type: "check", stage: "beforeTool", name, decision: "ask" });
        return pause("approval", input, approvers);
    }
    emit({ type: "check", stage: "beforeTool", name, decision: "allow" });
    const maxAttempts = effect === "read" || t.retry ? 4 : 1;
    if (shared.config.durable) {
        root.dispatching = { id: callId, safe: maxAttempts > 1 };
        await shared.save(shared.store, root);
    }
    // Progress skips afterTool, so it is held back when an afterTool hook will check the output.
    const screened = checks.some((c) => c.afterTool);
    let output: unknown;
    let sent = 0,
        last = 0;
    const began = Date.now();
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const timeout = AbortSignal.timeout(
            duration(t.timeout ?? "60s", undefined, `tool "${name}" timeout`),
        );
        const attemptSignal = AbortSignal.any([signal, timeout]);
        let active = true;
        try {
            output = await bounded(
                attemptSignal,
                () =>
                    t.run(structuredClone(input), {
                        ...view(scope),
                        audience: r.audience ?? "private",
                        context: structuredClone(r.context),
                        ...(r.thread ? { thread: r.thread } : {}),
                        callId,
                        signal: attemptSignal,
                        ...(credential == null ? {} : { credential }),
                        progress(data) {
                            if (!active || screened || attemptSignal.aborted) return;
                            // Each event is stored, so a chatty tool is held to a few a second,
                            // a bounded count and a small size; the rest is dropped.
                            const now = Date.now();
                            if (sent >= PROGRESS.count || now - last < PROGRESS.every) return;
                            let safe: unknown;
                            try {
                                safe = clean(data);
                                if ((JSON.stringify(safe) ?? "").length > PROGRESS.chars) return;
                            } catch {
                                return;
                            }
                            sent++;
                            last = now;
                            emit({ type: "progress", callId, data: safe });
                        },
                    }),
                (error) =>
                    log(shared, "warn", "Tool finished after it was stopped; honour ctx.signal", {
                        run: r.id,
                        tool: name,
                        callId,
                        ...(error === undefined ? {} : { err: error }),
                    }),
            );
            ms = Date.now() - began;
            break;
        } catch (error) {
            ms = Date.now() - began;
            signal.throwIfAborted();
            if (error instanceof ToolError) return finish(error.message, true);
            log(shared, "warn", timeout.aborted ? "Tool timed out" : "Tool failed", {
                run: r.id,
                tool: name,
                callId,
                attempt,
                err: error,
            });
            if (timeout.aborted)
                return finish(
                    effect === "read"
                        ? "Tool timed out"
                        : "Tool timed out. It may still complete, so check before calling it again.",
                    true,
                );
            if (attempt === maxAttempts) return finish("Tool failed", true);
            await delay(25 * 2 ** (attempt - 1), undefined, { signal });
        } finally {
            active = false;
        }
    }
    return complete(output);
}

// The question tool: add it to an agent's `tools` and a call opens a question wait.
export const askUser: Tool<{ question: string; options?: string[] }, never> = {
    name: "ask_user",
    description: "Ask the user a question before continuing.",
    effect: "read",
    input: {
        "~standard": {
            jsonSchema: {
                input: () => ({
                    type: "object",
                    properties: {
                        question: { type: "string" },
                        options: {
                            type: "array",
                            items: { type: "string" },
                            maxItems: 10,
                            description: "Answers the person can pick, when there are a few",
                        },
                    },
                    required: ["question"],
                }),
            },
            validate(input) {
                if (
                    !input ||
                    typeof input !== "object" ||
                    !("question" in input) ||
                    typeof input.question !== "string" ||
                    !input.question.trim()
                )
                    return { issues: ["Expected a question"] };
                const options: unknown = "options" in input ? input.options : undefined;
                if (options === undefined) return { value: { question: input.question } };
                const picks: unknown[] = Array.isArray(options) ? options : [];
                const strings = picks.filter(
                    (o): o is string => typeof o === "string" && !!o.trim() && o.length <= 75,
                );
                if (!Array.isArray(options) || picks.length > 10 || strings.length !== picks.length)
                    return { issues: ["Expected up to 10 short options"] };
                return { value: { question: input.question, options: strings } };
            },
        },
    },
    async run() {
        throw new AgentkitError("internal", "Questions must open a wait");
    },
};
