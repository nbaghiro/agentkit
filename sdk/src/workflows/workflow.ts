import { isDeepStrictEqual } from "node:util";
import type { Agent, AgentLimits, Schema, Tool } from "../runtime.ts";
import { AgentkitError, describeIssues, toIssues, type ErrorCode } from "../core/errors.ts";
import { toJson, type Jsonify } from "../core/json.ts";
import { view, type Duration, type Scope } from "../core/engine.ts";
import { newWaitId, type RunRecord, type Wait } from "../storage/store.ts";

// Thrown to unwind a workflow body when it stops for a wait or timer.
class Paused extends Error {}
export type WorkflowContext = Scope & {
    // Resolves to the agent's typed output, or its reply text. Each call has its own limits:
    // the agent's, or `options.limits` in their place. A name runs a registered or loaded agent.
    agent<O>(
        agent: Agent<O>,
        task: string,
        options?: { limits?: AgentLimits },
    ): Promise<Jsonify<O>>;
    agent(agent: string, task: string, options?: { limits?: AgentLimits }): Promise<unknown>;
    // A durable worker lost during a step runs it again, as Temporal does with activities. Pass
    // `retry: false` for a step that must not repeat: the run then stops for reconciliation.
    // Results are journaled as JSON, so the value comes back as JSON on the live run too.
    step<T>(name: string, fn: () => Promise<T>, options?: { retry?: boolean }): Promise<Jsonify<T>>;
    tool<I, O, In>(tool: Tool<I, O, In>, input: In): Promise<Jsonify<O>>;
    approval(
        name: string,
        options: { approvers?: string; show: unknown },
    ): Promise<{ approved: boolean }>;
    ask(text: string, options?: { choices?: string[] }): Promise<unknown>;
    sleep(duration: Duration): Promise<void>;
    until(date: Date): Promise<void>;
    // The current time, recorded so a replay sees the same value.
    now(): Date;
    id(): string;
    // True once a run reaches this point on code that has the patch; false for a run that got
    // here before the patch was deployed. Gate changed steps on it so runs in flight keep going.
    patched(id: string): boolean;
    // Starts the body again with `input` and an empty journal, for long loops.
    continueAsNew(input: unknown): Promise<never>;
};
// `I` is the validated input `run` receives; `In` is what callers pass to `runtime.run`.
export interface Workflow<I = unknown, O = unknown, In = I> {
    name: string;
    input: Schema<In, I>;
    // The most time one segment may spend working, between sleeps and waits. No limit by default.
    limits?: { time?: Duration };
    run(ctx: WorkflowContext, input: I): Promise<O>;
}
export function workflow<I, O, In = I>(definition: Workflow<I, O, In>): Workflow<I, O, In> {
    return definition;
}
export function workflowInput(a: Workflow, input: unknown, checkSize: (text: string) => void) {
    const stored = toJson(input, `Input for workflow "${a.name}"`);
    if (stored !== undefined)
        checkSize(typeof stored === "string" ? stored : JSON.stringify(stored));
    // Validate a copy so schema transforms cannot change the input saved for replay.
    const validated = a.input["~standard"].validate(structuredClone(stored));
    if ("then" in validated) {
        validated.catch(() => undefined);
        throw new AgentkitError(
            "invalid_config",
            `Workflow "${a.name}" input validation must be synchronous`,
        );
    }
    if (validated.issues) {
        const issues = toIssues(validated.issues);
        throw new AgentkitError(
            "invalid_input",
            `Invalid input for workflow "${a.name}": ${describeIssues(issues)}`,
            { issues },
        );
    }
    return stored;
}
export type JournalError = {
    code: ErrorCode;
    message: string;
    cause?: { name: string; message: string };
};
export type JournalEntry = {
    name: string;
    input: unknown;
    output?: unknown;
    error?: JournalError;
    ids: number;
    startIds?: number;
};
export interface Journal {
    input: unknown;
    entries: JournalEntry[];
    // How many times the body started over with continueAsNew. Part of every operation id.
    generation?: number;
    // The operation in flight, so a durable run stopped during it can be reconciled.
    receipt?: { id: string } & ({ output: unknown } | { error: string });
    current?: { index: number; name: string; input: unknown; ids: number };
}
type Outcome =
    { type: "waiting" } | { type: "toolDone"; error: boolean; value: unknown; output: string };
interface Driver {
    durable: boolean;
    beforeStep(id: string, retry: boolean): Promise<void>;
    agent(
        agent: Agent<unknown> | string,
        task: string,
        limits: AgentLimits | undefined,
        answer: Wait | undefined,
        signal: AbortSignal,
    ): Promise<Outcome>;
    save(): Promise<void>;
    duration(value: string): number;
    // An in-process sleep, which doesn't count against the workflow's time limit.
    wait(ms: number, signal: AbortSignal): Promise<void>;
    expires(): number;
    invoke(
        tool: Tool,
        input: unknown,
        id: string,
        settled: Wait | undefined,
        signal: AbortSignal,
    ): Promise<Outcome>;
}

function rebuild(error: JournalError) {
    return new AgentkitError(
        error.code,
        error.message,
        error.cause
            ? { cause: Object.assign(new Error(error.cause.message), { name: error.cause.name }) }
            : {},
    );
}
const RESUMABLE = ["agent.", "tool.", "approval.", "question."];

export async function runWorkflow(
    flow: Workflow,
    r: RunRecord,
    signal: AbortSignal,
    driver: Driver,
    answer?: Wait,
) {
    if (!r.workflow) throw new AgentkitError("internal", "Missing workflow journal");
    const journal = r.workflow;
    const paused = new Paused();
    // Ends an operation still running when the body has already finished.
    const leftover = new AbortController();
    const opSignal = AbortSignal.any([signal, leftover.signal]);
    // Failures that belong in the journal: what the workflow's own code can see and catch.
    const outcomes = new WeakSet<object>();
    let cursor = 0,
        ids = 0,
        waiting = false,
        closed = false,
        restart: { input: unknown } | undefined,
        busy: Promise<void> | undefined;
    const generation = () => journal.generation ?? 0;
    const opId = (i: number) => (generation() ? `step-${generation()}-${i}` : `step-${i}`);
    function outcome(error: JournalError) {
        const e = rebuild(error);
        outcomes.add(e);
        return e;
    }
    function claim(name: string, input: unknown) {
        signal.throwIfAborted();
        if (waiting || restart) throw paused;
        if (busy)
            throw new AgentkitError(
                "invalid_config",
                `Workflow "${flow.name}" started "${name}" while another ctx call was running. ` +
                    "ctx calls run one at a time: await each one, don't pass them to Promise.all, " +
                    "and inside a step use plain code such as Date.now()",
            );
        const i = cursor++;
        const previous = journal.entries[i];
        const expected = previous ?? journal.current;
        if (
            expected &&
            (expected.name !== name ||
                !isDeepStrictEqual(expected.input, input) ||
                ("index" in expected
                    ? expected.index !== i || expected.ids !== ids
                    : (expected.startIds ?? expected.ids) !== ids))
        )
            throw new AgentkitError(
                "replay_mismatch",
                `Workflow changed during replay: step ${i} was "${expected.name}", now "${name}"` +
                    (expected.name === name ? " with different input" : ""),
            );
        if (!previous && answer && !RESUMABLE.some((p) => name.startsWith(p)))
            throw new AgentkitError(
                "replay_mismatch",
                `Missing workflow checkpoint before "${name}"`,
            );
        return { i, previous };
    }
    async function record<T>(
        name: string,
        input: unknown,
        // What it resolves to is stored as JSON, and `T` is that JSON form.
        operation: (id: string) => Promise<unknown>,
    ): Promise<T> {
        const { i, previous } = claim(name, input);
        let settle = () => {};
        busy = new Promise<void>((resolve) => (settle = resolve));
        try {
            if (previous) {
                // A replayed call stays busy for a turn, as a live one would.
                await Promise.resolve();
                ids = previous.ids;
                if (previous.error) throw rebuild(previous.error);
                return structuredClone(previous.output) as T;
            }
            const startIds = ids;
            journal.current = { index: i, name, input, ids };
            let entry: { output?: unknown; error?: JournalError };
            try {
                const value = await operation(opId(i));
                signal.throwIfAborted();
                let output: unknown;
                try {
                    output = toJson(value, `Output of "${name}"`, "invalid_output");
                } catch (error) {
                    outcomes.add(error as object);
                    throw error;
                }
                entry = output === undefined ? {} : { output };
            } catch (error) {
                if (closed || opSignal.aborted || !outcomes.has(error as object)) throw error;
                const { code, message, cause } = error as AgentkitError;
                entry = {
                    error: {
                        code,
                        message,
                        ...(cause instanceof Error
                            ? { cause: { name: cause.name, message: cause.message } }
                            : {}),
                    },
                };
            }
            if (closed) throw new AgentkitError("internal", "Workflow body already finished");
            delete journal.current;
            journal.entries[i] = { name, input, ...entry, startIds, ids };
            await driver.save();
            if (entry.error) throw rebuild(entry.error);
            return structuredClone(entry.output) as T;
        } finally {
            if (!waiting && journal.current?.index === i) delete journal.current;
            busy = undefined;
            settle();
        }
    }
    // Records a value with no I/O, such as the time.
    function mark<T>(name: string, value: () => T): T {
        const { i, previous } = claim(name, null);
        if (previous) {
            ids = previous.ids;
            return previous.output as T;
        }
        const output = value();
        journal.entries[i] = { name, input: null, output, ids };
        return output;
    }
    function pause(): never {
        waiting = true;
        throw paused;
    }
    function request(
        kind: "approval" | "question",
        name: string,
        shown: unknown,
        approvers?: string,
    ) {
        if (approvers !== undefined && (typeof approvers !== "string" || !approvers.trim()))
            throw new AgentkitError("invalid_input", "Invalid reviewer label");
        const input = toJson(shown, `What ${kind} "${name}" shows`);
        return record(kind + "." + name, input, async (id) => {
            const callId = r.id + ":" + id;
            if (answer) {
                if (
                    answer.callId !== callId ||
                    answer.kind !== kind ||
                    answer.approvers !== approvers ||
                    answer.tool !== name ||
                    !isDeepStrictEqual(answer.input, input)
                )
                    throw new AgentkitError(
                        "replay_mismatch",
                        `Wait changed during replay at "${kind}.${name}"`,
                    );
                const current = answer;
                answer = undefined;
                if (kind === "approval") return { approved: current.status === "approved" };
                if (current.status !== "answered")
                    throw outcome({
                        code: "wait_unavailable",
                        message: `Question "${name}" ${current.status}`,
                    });
                return current.answer?.value;
            }
            const base = {
                id: newWaitId(),
                run: r.id,
                workspace: r.scope.workspace,
                askedBy: r.scope.user,
                tool: name,
                callId,
                input: structuredClone(input),
                effect: "read",
                status: "open",
                expires: new Date(Date.now() + driver.expires()).toISOString(),
            } as const;
            r.waits.push(
                kind === "approval"
                    ? { ...base, kind, ...(approvers ? { approvers } : {}) }
                    : { ...base, kind },
            );
            return pause();
        });
    }
    async function sleep(id: string, at: number) {
        if (!driver.durable) return driver.wait(at - Date.now(), opSignal);
        r.timer ??= { id, at };
        if (r.timer.id !== id)
            throw new AgentkitError("replay_mismatch", "Timer changed during replay");
        if (r.timer.at > Date.now()) pause();
        delete r.timer;
    }
    function failed(name: string, outcomeOf: Outcome & { type: "toolDone" }, code: ErrorCode) {
        return outcome({ code, message: `${name} failed: ${outcomeOf.output}` });
    }
    const ctx: WorkflowContext = {
        ...view(r.scope),
        // `record` stores the value as JSON and returns that, which is what Jsonify describes.
        step: <T>(name: string, fn: () => Promise<T>, options: { retry?: boolean } = {}) =>
            record<Jsonify<T>>("step." + name, null, async (id) => {
                await driver.beforeStep(id, options.retry !== false);
                try {
                    return await fn();
                } catch (error) {
                    if (opSignal.aborted) throw error;
                    const cause = error instanceof Error ? error : new Error(String(error));
                    throw outcome({
                        code: "step_failed",
                        message: `Step "${name}" failed (${cause.name})`,
                        cause: { name: cause.name, message: cause.message },
                    });
                }
            }),
        // One implementation for both overloads: the agent's own output type is its schema's.
        agent: (
            agent: Agent<unknown> | string,
            task: string,
            options: { limits?: AgentLimits } = {},
        ) => {
            const name = typeof agent === "string" ? agent : agent?.name;
            if (typeof task !== "string" || !task.trim())
                throw new AgentkitError("invalid_input", `ctx.agent("${name}") needs a task`);
            return record("agent." + name, task, async () => {
                const result = await driver.agent(agent, task, options.limits, answer, opSignal);
                answer = undefined;
                if (result.type === "waiting") return pause();
                if (result.error) throw failed(`Agent "${name}"`, result, "child_failed");
                return result.value;
            });
        },
        async tool<I, O, In>(t: Tool<I, O, In>, raw: In) {
            const input = toJson(raw, `Input of tool "${t.name}"`);
            return record("tool." + t.name, input, async (id) => {
                const result = await driver.invoke(t, input, id, answer, opSignal);
                answer = undefined;
                if (result.type === "waiting") return pause();
                if (result.error) throw failed(`Tool "${t.name}"`, result, "tool_failed");
                return result.value;
            });
        },
        approval: (name, opts) =>
            request("approval", name, opts.show, opts.approvers) as Promise<{ approved: boolean }>,
        ask: (text, opts) => request("question", "ask", { text, ...opts }),
        sleep(time) {
            const ms = driver.duration(time);
            return record("sleep", time, (id) => sleep(id, Date.now() + ms));
        },
        until(date) {
            if (!(date instanceof Date) || Number.isNaN(date.getTime()))
                throw new AgentkitError("invalid_input", "ctx.until needs a valid Date");
            return record("until", date.toISOString(), (id) => sleep(id, date.getTime()));
        },
        now: () => new Date(mark("now", () => Date.now())),
        id: () => r.id + "-" + (generation() ? generation() + "-" : "") + ids++,
        patched(id) {
            if (typeof id !== "string" || !id.trim())
                throw new AgentkitError("invalid_input", "ctx.patched needs an id");
            const name = "patch." + id;
            const previous = journal.entries[cursor];
            if (previous && previous.name !== name) return false;
            // A run resuming at a wait or timer reached it before this patch existed.
            if (!previous && (journal.current || answer || r.timer)) return false;
            return mark(name, () => true);
        },
        async continueAsNew(input) {
            if (busy)
                throw new AgentkitError(
                    "invalid_config",
                    "ctx.continueAsNew can't run while another ctx call is running",
                );
            if (journal.current || answer || r.timer || cursor !== journal.entries.length)
                throw new AgentkitError(
                    "replay_mismatch",
                    "Incomplete workflow replay before continueAsNew",
                );
            restart = { input: toJson(input, "ctx.continueAsNew input") };
            throw paused;
        },
    };
    async function validated(value: unknown) {
        const checked = await flow.input["~standard"].validate(structuredClone(value));
        if (checked.issues)
            throw new AgentkitError(
                "invalid_input",
                `Input for workflow "${flow.name}" doesn't match its schema`,
            );
        return checked.value;
    }
    for (;;) {
        cursor = ids = 0;
        try {
            const output = await flow.run(ctx, await validated(journal.input));
            if (busy)
                throw new AgentkitError(
                    "invalid_config",
                    `Workflow "${flow.name}" returned before a ctx call it started had finished`,
                );
            if (!restart) {
                if (waiting) return { status: "waiting" } as const;
                if (answer || journal.current || r.timer || cursor !== journal.entries.length)
                    throw new AgentkitError("replay_mismatch", "Incomplete workflow replay");
                return {
                    status: "done",
                    output: toJson(output, `Output of workflow "${flow.name}"`, "invalid_output"),
                } as const;
            }
        } catch (e) {
            if (!restart) {
                if (e instanceof Paused)
                    return { status: r.timer ? "sleeping" : "waiting" } as const;
                throw e;
            }
        } finally {
            if (busy) {
                closed = true;
                leftover.abort();
                await busy;
            }
        }
        if (closed)
            throw new AgentkitError(
                "invalid_config",
                "ctx.continueAsNew ran with a call in flight",
            );
        if (waiting)
            throw new AgentkitError("invalid_config", "ctx.continueAsNew ran during a wait");
        await validated(restart.input);
        journal.input = restart.input;
        journal.entries = [];
        journal.generation = generation() + 1;
        delete journal.current;
        restart = undefined;
        await driver.save();
    }
}
