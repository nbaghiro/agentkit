import { randomUUID } from "node:crypto";
import { newRunId, type RunId } from "../storage/store.ts";
import { AgentkitError, type ErrorCode } from "../core/errors.ts";
import { internals, type Internals } from "../core/internal.ts";
import type { Audience, RunEvent, Runtime, Target, UserClient, UserScope } from "../runtime.ts";
import type { Actor } from "../core/engine.ts";
import {
    carrierKeywords,
    consentKey,
    keyword,
    yesNo,
    type Channel,
    type FileRef,
    type Incoming,
    type Keyword,
    type Place,
    type Verb,
} from "./channel.ts";
import {
    plainWidget,
    publicError,
    settledWidget,
    typedYes,
    waitWidget,
    type ChatEvent,
} from "./outbound.ts";
import { readLink } from "./web.ts";
import type { AgentInput } from "../clients.ts";

export {
    carrierKeywords,
    channel,
    keyword,
    placeOf,
    ChannelError,
    type Action,
    type BatchWindow,
    type Channel,
    type ChannelCapabilities,
    type FileRef,
    type FilledCard,
    type Incoming,
    type Json,
    type Keyword,
    type Keywords,
    type Layout,
    type Outbound,
    type Place,
    type RenderContext,
    type Rendered,
    type Renderer,
    type Renderers,
    type SendContext,
    type Sent,
    type Stream,
    type Verb,
} from "./channel.ts";
export { slack, type SlackOptions, type SlackPlace } from "./slack.ts";
export { linq, type LinqOptions, type LinqPlace } from "./linq.ts";
export { web, type Links, type WebPlace } from "./web.ts";
export { bubbles, escapeSlack, fromSlack, splitText, toMrkdwn, toPlain } from "./format.ts";
export type { ChatEvent, Part } from "./outbound.ts";

function json(data: unknown, status = 200) {
    return Response.json(data, { status, headers: { "cache-control": "no-store" } });
}
function text(value: unknown) {
    if (typeof value !== "string" || !value.trim() || value.length > 32768)
        throw new AgentkitError("invalid_input", "Invalid text");
    return value;
}
// Failures every retry of an event would hit again: the wait is gone or isn't theirs, the answer
// doesn't fit it, or the input is invalid. Anything else, such as a store that didn't answer or a
// bug, is left for the platform to deliver again.
const REFUSALS: unknown[] = [
    "wait_unavailable",
    "invalid_input",
    "invalid_scope",
    "unknown_target",
];
const refused = (error: unknown) => error instanceof AgentkitError && REFUSALS.includes(error.code);
// Only a person reaches the runtime from a channel: an identity with no user is refused, never
// widened to the workspace.
function person(actor: Actor | null | undefined): UserScope | undefined {
    if (!actor || typeof actor !== "object") return undefined;
    const { workspace, user }: Partial<Record<keyof Actor, unknown>> = actor;
    if (typeof workspace !== "string" || !workspace.trim()) return undefined;
    if (typeof user !== "string" || !user.trim()) return undefined;
    return { workspace, user };
}
// Reads at most `max` bytes, before any signature check or parsing.
async function read(request: Request, max: number): Promise<string | undefined> {
    if (Number(request.headers.get("content-length") ?? 0) > max) return undefined;
    if (!request.body) return "";
    const reader: ReadableStreamDefaultReader<Uint8Array> = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > max) {
            await reader.cancel();
            return undefined;
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
}
const WEBHOOK_BYTES = 1_000_000;
const WEBCHAT_BYTES = 256_000;
// The HTTP status for a web request that failed; anything not listed is a 500.
const STATUS: Partial<Record<ErrorCode, number>> = {
    invalid_input: 400,
    invalid_scope: 400,
    wait_unavailable: 404,
    unknown_target: 404,
    unavailable: 404,
    conflict: 409,
};
function status(error: unknown): number {
    if (error instanceof SyntaxError) return 400;
    return (error instanceof AgentkitError && STATUS[error.code]) || 500;
}
type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        throw new AgentkitError("invalid_input", "Invalid request");
    return { ...value };
}

// A button a widget declares, found by its action.
function declared(host: Internals, widget: string, action: string) {
    return host.widgets
        .get(widget)
        ?.layout?.body.flatMap((n) => (n.type === "buttons" ? n.buttons : []))
        .find((b) => b.action === action);
}
/** Words a channel answers itself. Each may be replaced with your own text. */
export type Replies = {
    /** After HELP or INFO. */
    help: string;
    /** After STOP and the other opt-out words. Nothing else is sent after it. */
    stopped: string;
    /** After START or UNSTOP, or YES from someone who opted out. */
    started: string;
    /** After a message with neither text nor a file the channel can read. */
    unsupported: string;
    /** After a click or YES/NO on a request someone already answered. */
    already: string;
    /** After YES or NO to a request that pays or deletes, which takes a button or link. */
    needsButton: string;
};
const REPLIES: Replies = {
    help: "Reply STOP to stop messages, START to start them again.",
    stopped: "You won't get more messages. Reply START to start again.",
    started: "Messages are back on. Reply STOP to stop them.",
    unsupported: "Sorry, I can't read that kind of message.",
    already: "That request was already answered.",
    needsButton:
        "This request can't be approved by text. Use the link in it, or answer it in the app.",
};
/** A message a channel is about to start a run for, so `agent` can pick who answers. */
export type ChannelMessage = {
    scope: UserScope;
    // The channel's name, such as "slack". The platform's own conversation is in `place`.
    channel: string;
    team?: string;
    sender: string;
    place: Place;
    thread: string;
    audience: Audience;
    text: string;
    files?: FileRef[];
};
/**
 * Who sent a platform event, for `identify`: the channel's name, the platform's ids for the
 * account and person, where they wrote (the Slack conversation is `place.conversation`, the Linq
 * chat `place.chat`), and the webhook request.
 */
export type Sender = {
    channel: string;
    team?: string;
    sender: string;
    place: Place;
    request: Request;
};
export type HandlerOptions = {
    // The agent that answers, or a function that picks one for each message.
    agent: Target | ((message: ChannelMessage) => Target | Promise<Target>);
    // Maps the platform's sender to a person, or null for someone you don't know. A null is
    // answered with 200, so the platform doesn't retry or count it as a failed delivery.
    identify(sender: Sender): Promise<Actor | null>;
    replies?: Partial<Replies>;
    // The platform's delivery and read reports on what the channel sent. A throw makes the
    // platform send the report again.
    receipt?(receipt: Receipt): Promise<void>;
};
/** A platform's report on a sent message. `key` is the delivery's id when the platform echoes it. */
export type Receipt = {
    channel: string;
    message: string;
    status: "delivered" | "read" | "failed";
    key?: string;
    reason?: string;
};
export type WebHandlerOptions = {
    agent: Target;
    // Turns your session into a person, or null.
    identify(request: Request): Promise<Actor | null>;
    // Not used on the web: present so webhook options passed here fail to type-check.
    replies?: undefined;
    receipt?: undefined;
    // Send raw run events instead of parts, for debugging.
    trace?: boolean;
    // "own" lets the page continue any private thread of the person's, such as their SMS
    // conversation; replies to it go back to the page. Default "web": web threads only.
    threads?: "web" | "own";
};
const UNIT_MS = { ms: 1, s: 1000, m: 60_000 };
function durationMs(value: string) {
    const [, n, unit] = /^(\d+)(ms|s|m)$/.exec(value) ?? [];
    return Number(n) * (unit === "s" || unit === "m" || unit === "ms" ? UNIT_MS[unit] : 0);
}

/** Whether this person sent STOP on a channel and hasn't sent START there since. */
export async function optedOut(
    runtime: Runtime,
    scope: UserScope,
    channel: string,
): Promise<boolean> {
    return (await internals(runtime).store.read<boolean>(scope, consentKey(channel))) === false;
}

/** The options for one channel's handler: `WebHandlerOptions` for "web", else `HandlerOptions`. */
export type OptionsFor<N extends string> = N extends "web" ? WebHandlerOptions : HandlerOptions;
/**
 * A Fetch handler for one channel of the runtime. Webhook channels verify the signature, record
 * each event once per person, and answer within the platform's timeout; replies go out through
 * the channel's `send`. "web" serves the web chat routes.
 */
export function handler<N extends string>(
    runtime: Runtime,
    name: N,
    options: OptionsFor<N>,
): (request: Request) => Promise<Response> {
    const host = internals(runtime);
    const ch = host.channel(name);
    if (!ch)
        throw new AgentkitError(
            "invalid_config",
            `No channel "${name}": add it to createRuntime({ channels })`,
        );
    const given: HandlerOptions | WebHandlerOptions = options;
    if (name === "web") {
        if ("replies" in given || "receipt" in given)
            throw new AgentkitError(
                "invalid_config",
                "handler(runtime, \"web\") takes WebHandlerOptions: identify gets the request",
            );
        return webHandler(host, given as WebHandlerOptions);
    }
    return hookHandler(host, ch, given as HandlerOptions);
}

function hookHandler(host: Internals, ch: Channel, options: HandlerOptions) {
    const { store } = host;
    const replies = { ...REPLIES, ...options.replies };
    const name = ch.name;
    // Each person's handled events, so a platform's retry is acknowledged without a second turn.
    const prefix = host.app ? "app:" + JSON.stringify(host.app) + ":" : "";
    const RECEIPTS = prefix + "channel:receipts";
    // Slack retries for minutes and Linq for up to a day.
    const RECEIPT_FOR = 3 * 24 * 3_600_000;
    // A claim older than this belongs to a request that died, so a retry may take it over.
    const CLAIM_FOR = 60_000;
    type Receipt = { at: number; done?: true; run?: RunId };
    async function claim(scope: UserScope, key: string): Promise<RunId | "done" | "busy"> {
        let state: RunId | "done" | "busy" = "busy";
        const now = Date.now();
        await store.update<Record<string, Receipt>>(scope, RECEIPTS, (current = {}) => {
            const kept = Object.fromEntries(
                Object.entries(current).filter(([, r]) => r.at + RECEIPT_FOR > now),
            );
            const seen = kept[key];
            if (seen?.done) state = "done";
            else if (seen && seen.at + CLAIM_FOR > now) state = "busy";
            else {
                // Keep the reserved ID across a lost acknowledgement and claim takeover.
                state = seen?.run ?? newRunId();
                return { ...kept, [key]: { at: now, run: state } };
            }
            return kept;
        });
        return state;
    }
    // Senders `identify` didn't know, logged once each so a busy channel doesn't flood the log.
    const strangers = new Set<string>();
    function stranger(e: Exclude<Incoming, { type: "receipt" }>) {
        const who = (e.team ?? "") + ":" + e.sender;
        if (strangers.has(who)) return;
        if (strangers.size >= 1_000) strangers.clear();
        strangers.add(who);
        host.log("warn", "A channel event came from someone identify doesn't know; ignored", {
            channel: name,
            sender: e.sender,
            ...(e.team === undefined ? {} : { team: e.team }),
        });
    }
    async function settle(scope: UserScope, key: string, done: boolean) {
        await store.update<Record<string, Receipt>>(scope, RECEIPTS, (current = {}) => {
            const { [key]: _claim, ...rest } = current;
            return done ? { ...rest, [key]: { at: Date.now(), done: true } } : rest;
        });
    }
    async function one(e: Incoming, request: Request): Promise<Response | undefined> {
        if (e.type === "receipt") {
            if (!options.receipt) return undefined;
            try {
                const { type: _type, id: _id, ...receipt } = e;
                await options.receipt({ channel: name, ...receipt });
            } catch (error) {
                host.log("error", "A receipt hook failed; the platform may send it again", {
                    channel: name,
                    event: e.id,
                    err: error,
                });
                return json({ error: "Try again" }, 500);
            }
            return undefined;
        }
        let scope: UserScope | undefined;
        try {
            scope = person(
                await options.identify({
                    channel: name,
                    sender: e.sender,
                    place: e.place,
                    request,
                    ...(e.team === undefined ? {} : { team: e.team }),
                }),
            );
        } catch (error) {
            host.log("error", "Channel identify failed; the platform may send it again", {
                channel: name,
                event: e.id,
                err: error,
            });
            return json({ error: "Try again" }, 500);
        }
        // A refusal that a retry won't change, so the platform hears it was received.
        if (!scope) {
            stranger(e);
            return json({ ok: false, error: "Unknown identity" });
        }
        const key = JSON.stringify([name, e.team ?? "", e.id]);
        const claimed = await claim(scope, key);
        if (claimed === "done") return undefined;
        // Still in hand elsewhere: a failure there releases it, so the platform should try again.
        if (claimed === "busy") return json({ error: "In progress" }, 503);
        try {
            if (!(await store.get(scope, claimed)))
                await route(host.client(scope, name, undefined, claimed), scope, key, e, claimed);
        } catch (error) {
            if (refused(error)) {
                await settle(scope, key, true);
                return json({ ok: false, error: "Event not accepted" });
            }
            host.log("error", "Channel event failed; the platform may send it again", {
                channel: name,
                event: e.id,
                err: error,
            });
            if (await store.get(scope, claimed)) await settle(scope, key, true);
            else await settle(scope, key, false);
            return json({ error: "Try again" }, 500);
        }
        await settle(scope, key, true);
        return undefined;
    }
    // Answers the event: settles a wait, records a message, or starts a run. A run's reply comes
    // later through the channel's `send`; this only waits until the run is accepted.
    async function route(
        client: UserClient,
        scope: UserScope,
        key: string,
        e: Exclude<Incoming, { type: "receipt" }>,
        run: RunId,
    ) {
        const thread = name + ":" + ch.thread(e.place);
        let audience: Audience = e.type === "message" ? e.audience : "private";
        // Kept in the outbox, so a reply such as the one to STOP doesn't depend on the platform
        // sending the event again.
        const notice = (words: string, word?: Keyword) =>
            host.notice({
                id: key,
                scope,
                thread,
                audience,
                text: words,
                ...(word ? { keyword: word } : {}),
            });
        // The wait must be one of this thread's, so a click or note can't reach another.
        const belongs = async (wait: string) => {
            const open = await client.waits.get(wait);
            if (open && !(await client.waits.list({ thread })).some((w) => w.id === wait))
                throw new AgentkitError("wait_unavailable", "That request belongs elsewhere");
            return open;
        };
        const answer = async (wait: string, verb: Exclude<Verb, "changes">, value?: unknown) => {
            await belongs(wait);
            const answered = await host.settle(
                scope,
                wait,
                verb === "approve" ? "approved" : verb === "decline" ? "declined" : "answered",
                value,
            );
            if (answered.status === "already") await notice(replies.already);
        };
        if (e.type === "answer") {
            audience = (await client.threads.get(thread))?.audience ?? "private";
            if (e.verb !== "changes")
                return answer(e.wait, e.verb, e.verb === "decline" ? e.reason : e.value);
            // Asking for changes declines with the person's note. The channel asks for it only
            // once the wait is known to be theirs to answer.
            const open = await belongs(e.wait);
            if (!open) throw new AgentkitError("wait_unavailable", "Wait unavailable");
            if (open.status !== "open") return notice(replies.already);
            if (!(await host.answerable(scope, e.wait)))
                throw new AgentkitError("wait_unavailable", "That request isn't theirs to answer");
            if (!e.prompt) return answer(e.wait, "decline", e.reason ?? "Changes were asked for");
            return e.prompt();
        }
        if (e.type === "reaction") {
            const info = await client.threads.get(thread);
            if (!info || info.channel !== name) return;
            await client.threads.add(thread, {
                text: `Reacted with :${e.reaction}:`,
                id: e.id,
                audience: info.audience,
            });
            return;
        }
        if (e.type === "press") {
            const info = await client.threads.get(thread);
            if (!info || info.channel !== name || !declared(host, e.widget, e.action))
                throw new AgentkitError("invalid_input", "That button belongs elsewhere");
            audience = info.audience;
            return start(client, scope, thread, e, audience, {
                text: `Pressed "${e.label}"` + (e.value ? ` (${e.value})` : ""),
            });
        }
        const info = await host.open(scope, thread, e.audience, { channel: name, place: e.place });
        if (info.channel !== name)
            throw new AgentkitError(
                "invalid_input",
                `The thread belongs to the ${String(info.channel)} channel`,
            );
        if (ch.capabilities.optOut) {
            const consent = consentKey(name);
            const word = keyword(e.text, ch.keywords ?? carrierKeywords);
            if (word === "stop") {
                await store.update(scope, consent, () => false);
                // A run in progress may still show typing; it stops now.
                if (ch.typing && ch.capabilities.typing)
                    await ch
                        .typing(e.place, false, {
                            key,
                            scope,
                            signal: AbortSignal.timeout(10_000),
                            optedOut: true,
                            retry: false,
                        })
                        .catch((error: unknown) =>
                            host.log("warn", "Typing failed", { channel: name, err: error }),
                        );
                return notice(replies.stopped, "stop");
            }
            // HELP is answered whatever the person's consent, as carriers expect.
            if (word === "help") return notice(replies.help, "help");
            const out = (await store.read(scope, consent)) === false;
            if (word === "start" || (out && yesNo(e.text) === "yes")) {
                await store.update(scope, consent, () => true);
                return notice(replies.started, "start");
            }
            if (out) return;
        }
        if (!e.text.trim() && !e.files?.length) return notice(replies.unsupported);
        if (e.audience === "private" && !e.files?.length) {
            const word = yesNo(e.text);
            if (word) {
                const [only, ...more] = await client.waits.list({ thread, kind: "approval" });
                if (only && !more.length) {
                    if (!typedYes(only)) return notice(replies.needsButton);
                    return answer(only.id, word === "yes" ? "approve" : "decline");
                }
            }
            const [question, ...others] = await client.waits.list({ thread, kind: "question" });
            if (question && !others.length) return answer(question.id, "answer", e.text);
        }
        const recorded = e.text.trim() || "Sent " + (e.files?.map((f) => f.name).join(", ") ?? "");
        if (!e.addressed || info.handedOff) {
            await client.threads.add(thread, { text: recorded, id: e.id, audience: e.audience });
            return;
        }
        if (quiet) return hold(scope, thread, e, run);
        return start(client, scope, thread, e, e.audience, {
            text: e.text,
            ...(e.files?.length ? { files: e.files } : {}),
        });
    }
    async function start(
        client: UserClient,
        scope: UserScope,
        thread: string,
        e: Exclude<Incoming, { type: "receipt" }>,
        audience: Audience,
        input: { text: string; files?: FileRef[] },
    ) {
        const agent =
            typeof options.agent === "function"
                ? await options.agent({
                      scope,
                      channel: name,
                      sender: e.sender,
                      place: e.place,
                      thread,
                      audience,
                      ...input,
                      ...(e.team === undefined ? {} : { team: e.team }),
                  })
                : options.agent;
        const value: AgentInput = input.files ? input : input.text;
        const run = client.run(agent, value, { thread, audience });
        await host.accepted(run);
    }
    // With a batch window, quick texts wait in the store and become one turn once the person
    // stops typing. Texts still waiting when the runtime closes or its process stops stay in the
    // store and go with the person's next text.
    const quiet = ch.batch ? durationMs(ch.batch) : 0;
    type Part = { texts: string[]; files: FileRef[]; audience: Audience; ids?: RunId[] };
    type Batch = Part & { due: number; more?: Part[]; sending?: boolean };
    type Message = Extract<Incoming, { type: "message" }>;
    const batchKey = (thread: string) => prefix + "channel:batch:" + thread;
    async function hold(scope: UserScope, thread: string, e: Message, run: RunId) {
        const texts = e.text.trim() ? [e.text] : [];
        const files = e.files ?? [];
        if (
            (!texts.length && !files.length) ||
            e.text.length > host.maxInput ||
            files.length > host.maxFiles
        )
            throw new AgentkitError("invalid_input", "Invalid message for batch");
        await store.update<Batch>(scope, batchKey(thread), (current) => {
            const due = Date.now() + quiet;
            const part = { texts, files, audience: e.audience, ids: [run] };
            if (!current?.texts.length && !current?.files.length) return { ...part, due };
            const more = current.more ?? [];
            if ([current, ...more].some((p) => p.ids?.includes(run))) return current;
            const last = more.at(-1) ?? current;
            const joined = [...last.texts, ...texts];
            if (
                (last === current && current.sending) ||
                joined.join("\n").length > host.maxInput ||
                last.files.length + files.length > host.maxFiles
            )
                return { ...current, due, more: [...more, part] };
            last.texts = joined;
            last.files.push(...files);
            last.ids = [...(last.ids ?? []), run];
            return { ...current, due };
        });
        later(scope, thread, e, quiet);
    }
    function later(scope: UserScope, thread: string, e: Message, wait: number) {
        host.later(wait, () => {
            release(scope, thread, e).catch((error: unknown) =>
                host.log("error", "A batched turn failed to start; its texts wait for the next", {
                    channel: name,
                    thread,
                    err: error,
                }),
            );
        });
    }
    async function release(scope: UserScope, thread: string, e: Message) {
        const key = batchKey(thread);
        await store.serial(scope.workspace, JSON.stringify([key, scope.user]), async () => {
            for (;;) {
                const batch = await store.update<Batch>(scope, key, (current) => {
                    if (!current) return { due: 0, texts: [], files: [], audience: e.audience };
                    if (!current.due || current.due > Date.now()) return current;
                    return { ...current, sending: true, ids: current.ids ?? [newRunId()] };
                });
                if (!batch?.due) return;
                if (!batch.sending || batch.due > Date.now())
                    return later(scope, thread, e, batch.due - Date.now());
                const id = batch.ids?.[0];
                if (!id) return;
                try {
                    if (
                        !(await store.get(scope, id)) &&
                        (!ch.capabilities.optOut ||
                            (await store.read(scope, consentKey(name))) !== false)
                    )
                        await start(
                            host.client(scope, name, undefined, id),
                            scope,
                            thread,
                            e,
                            batch.audience,
                            {
                                text: batch.texts.join("\n"),
                                ...(batch.files.length ? { files: batch.files } : {}),
                            },
                        );
                } catch (error) {
                    if (!refused(error)) {
                        await store.update<Batch>(scope, key, (current = batch) => ({
                            ...current,
                            sending: false,
                        }));
                        throw error;
                    }
                    host.log("warn", "Invalid channel batch skipped", {
                        channel: name,
                        thread,
                        err: error,
                    });
                }
                await store.update<Batch>(scope, key, (current = batch) => {
                    const [next, ...more] = current.more ?? [];
                    return next
                        ? { ...next, more, due: current.due }
                        : { due: 0, texts: [], files: [], audience: e.audience };
                });
            }
        });
    }
    return async (request: Request) => {
        if (request.method !== "POST") return json({ error: "Unauthorized" }, 401);
        const body = await read(request, WEBHOOK_BYTES);
        if (body === undefined) return json({ error: "Too large" }, 413);
        let verified = false;
        try {
            verified = await ch.verify(request, body);
        } catch (error) {
            host.log("warn", "Channel verify threw", { channel: name, err: error });
        }
        if (!verified) return json({ error: "Unauthorized" }, 401);
        let events: Incoming[] | Response;
        try {
            events = await ch.parse(request, body);
        } catch {
            return json({ error: "Bad event" }, 400);
        }
        if (events instanceof Response) return events;
        let response: Response | undefined;
        for (const e of events) {
            const answered = await one(e, request).catch((err: unknown) => {
                host.log("error", "Channel receipt storage failed", {
                    channel: name,
                    event: e.id,
                    err,
                });
                return json({ error: "Try again" }, 500);
            });
            if (answered && (!response || !answered.ok)) response = answered;
        }
        return response ?? json({ ok: true });
    };
}

// Run events as the web page reads them: parts, with waits as widgets. Subagents' events and
// tool details stay on the server unless `trace` is set.
function chatEvents(host: Internals) {
    return (e: RunEvent): ChatEvent | undefined => {
        if (e.parent && e.type !== "widget") return undefined;
        const at = { run: e.run, seq: e.seq };
        switch (e.type) {
            case "start":
                return { ...at, type: "start" };
            case "text":
                return { ...at, type: "text", delta: e.delta };
            case "call":
                return { ...at, type: "status", callId: e.callId, text: "Using " + e.name };
            case "handoff":
                return { ...at, type: "status", text: "Handed to " + e.to };
            case "step":
                return { ...at, type: "step" };
            case "error":
                return {
                    ...at,
                    type: "error",
                    code: e.code,
                    message: publicError(e.code),
                    ...(e.willRetry ? { willRetry: true } : {}),
                };
            case "done":
                return {
                    ...at,
                    type: "done",
                    result: e.result.error
                        ? { ...e.result, error: publicError(e.result.code) }
                        : e.result,
                };
            case "wait": {
                // The page draws buttons, so a wait never needs a signed link here.
                const part =
                    e.wait.status === "open"
                        ? waitWidget(e.wait, e.agent, { workspace: "", user: "" }, undefined)
                        : settledWidget(e.wait, e.wait.status);
                return {
                    ...at,
                    ...part,
                    waiting: e.wait.status === "open",
                    ...plainWidget(part.name, part.data, host.widgets),
                };
            }
            case "widget": {
                const part = {
                    type: "widget" as const,
                    name: e.name,
                    data: e.data,
                    ...(e.callId ? { id: e.callId } : {}),
                };
                return { ...at, ...part, ...plainWidget(e.name, e.data, host.widgets) };
            }
            case "thinking":
            case "progress":
            case "result":
            case "check":
            case "memory":
            case "prompt":
                return undefined;
        }
    };
}

function webHandler(host: Internals, options: WebHandlerOptions) {
    const links = host.links;
    function stream(source: AsyncIterable<RunEvent>, live: boolean, thread?: string) {
        const encoder = new TextEncoder();
        const parts = chatEvents(host);
        // Without trace, people see the reply: text, waits and the end, plus `step` and retry
        // errors, so a client can drop text from a model call that starts over.
        const shown = (e: RunEvent): unknown => (options.trace ? e : parts(e));
        const body = new ReadableStream<Uint8Array>({
            async start(controller) {
                try {
                    for await (const e of source) {
                        const out = shown(e);
                        if (!out) continue;
                        // Live text deltas share their stored event's seq, so they carry no id:
                        // a reconnect resumes after the last whole event.
                        const delta = live && (e.type === "text" || e.type === "thinking");
                        controller.enqueue(
                            encoder.encode(
                                (delta ? "" : "id: " + e.seq + "\n") +
                                    "data: " +
                                    JSON.stringify(out) +
                                    "\n\n",
                            ),
                        );
                    }
                    controller.close();
                } catch (error) {
                    controller.error(error);
                }
            },
        });
        return new Response(body, {
            headers: {
                "content-type": "text/event-stream",
                "cache-control": "no-store",
                ...(thread ? { "agentkit-thread": thread } : {}),
            },
        });
    }
    async function who(request: Request) {
        try {
            return { scope: person(await options.identify(request)) };
        } catch (error) {
            host.log("error", "Webchat identify failed", { err: error });
            return { failed: true as const };
        }
    }
    return async (request: Request) => {
        const url = new URL(request.url);
        const { pathname, searchParams } = url;
        const waitId = /^\/waits\/([^/]+)$/.exec(pathname)?.[1];
        try {
            let raw: string | undefined;
            let data: Fields = {};
            if (request.method === "POST") {
                if (request.headers.get("content-type")?.split(";")[0] !== "application/json")
                    return json({ error: "Expected JSON" }, 400);
                raw = await read(request, WEBCHAT_BYTES);
                if (raw === undefined) return json({ error: "Too large" }, 413);
                data = fields(JSON.parse(raw));
            }
            // A signed link speaks for one person about one wait, with no session. Its token
            // comes in the body or a header, never the URL, so it stays out of server logs.
            const token =
                waitId && links
                    ? (data.token ?? request.headers.get("agentkit-link") ?? undefined)
                    : undefined;
            const linked = token && waitId && links ? readLink(links, waitId, token) : undefined;
            if (token && !linked) return json({ error: "Invalid or expired link" }, 401);
            let scope: UserScope | undefined = linked ? person(linked) : undefined;
            if (!scope) {
                const found = await who(request);
                if ("failed" in found) return json({ error: "Something went wrong" }, 500);
                scope = found.scope;
            }
            if (!scope) return json({ error: "Unauthorized" }, 401);
            const client = host.client(scope, "web");
            if (request.method === "GET" && pathname === "/events") {
                const id = text(searchParams.get("run"));
                // A browser reconnects to the same URL with the header, which is then newer.
                const cursor = request.headers.get("last-event-id") ?? searchParams.get("after");
                const after = Number(cursor ?? 0);
                if (!Number.isSafeInteger(after) || after < 0)
                    throw new AgentkitError("invalid_input", "Invalid cursor");
                return stream(client.runs.follow(id, { after, signal: request.signal }), false);
            }
            if (request.method === "GET" && waitId) {
                const wait = await client.waits.get(waitId);
                if (!wait) throw new AgentkitError("wait_unavailable", "Wait unavailable");
                const run = await client.runs.get(wait.run);
                const part = waitWidget(wait, run?.agent ?? "", scope, undefined);
                return json({ ...part, ...plainWidget(part.name, part.data, host.widgets) });
            }
            if (request.method !== "POST") return json({ error: "Unknown route" }, 404);
            const resolveThread = async (name: string, create: boolean) => {
                let thread = "web:" + name;
                let via: { channel: string; place: Place } | undefined;
                if (options.threads === "own") {
                    const own = await host.store.thread(scope, name);
                    if (own?.channel && own.channel !== "web" && own.audience === "private") {
                        thread = name;
                        via = { channel: "web", place: { thread: name } };
                    }
                }
                if (!via) {
                    const info = create
                        ? await host.open(scope, thread, "private", {
                              channel: "web",
                              place: { thread: name },
                          })
                        : await host.store.thread(scope, thread);
                    if (info?.channel !== "web")
                        throw new AgentkitError("invalid_input", "That thread belongs elsewhere");
                }
                return { thread, via };
            };
            if (pathname === "/messages") {
                const name = data.thread === undefined ? randomUUID() : text(data.thread);
                const { thread, via } = await resolveThread(name, true);
                const run = host
                    .client(scope, "web", via)
                    .run(options.agent, text(data.text), { thread, audience: "private" });
                if (request.headers.get("accept")?.includes("text/event-stream"))
                    return stream(run, true, name);
                const result = await run.result;
                return json({
                    run: run.id,
                    thread: name,
                    result: result.error ? { ...result, error: publicError(result.code) } : result,
                });
            }
            if (pathname === "/actions") {
                // A button on a widget a tool or agent showed: only actions the widget declares,
                // and the press reaches the agent as the person's message.
                const name = text(data.widget);
                const action = text(data.action);
                const button = declared(host, name, action);
                if (!button) throw new AgentkitError("invalid_input", "Unknown action");
                const nameOnWeb = text(data.thread);
                const { thread, via } = await resolveThread(nameOnWeb, false);
                const value = typeof data.value === "string" ? data.value.slice(0, 200) : "";
                const label = button.label.includes("{") ? action : button.label;
                const run = host
                    .client(scope, "web", via)
                    .run(
                        options.agent,
                        `Pressed "${label}" on ${name}` + (value ? ` (${value})` : ""),
                        { thread, audience: "private" },
                    );
                await host.accepted(run);
                return json({ run: run.id, thread: nameOnWeb });
            }
            if (waitId) {
                // `action` is the field's earlier name, still read for clients built before.
                const verb = data.verb ?? data.action;
                const answered =
                    verb === "approve"
                        ? await client.approve(waitId)
                        : verb === "decline"
                          ? await client.decline(
                                waitId,
                                typeof data.reason === "string" ? { reason: data.reason } : {},
                            )
                          : verb === "answer"
                            ? await client.answer(waitId, data.value)
                            : undefined;
                if (!answered) throw new AgentkitError("invalid_input", "Unknown verb");
                return json(answered);
            }
            return json({ error: "Unknown route" }, 404);
        } catch (error) {
            const code = status(error);
            if (code === 500) {
                host.log("error", "Webchat request failed", { err: error });
                return json({ error: "Something went wrong" }, 500);
            }
            return json({ error: "Invalid request or unavailable resource" }, code);
        }
    };
}
