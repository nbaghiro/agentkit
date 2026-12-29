import { AgentkitError, isCode } from "../core/errors.ts";
import { jsonText } from "../core/json.ts";
import type { FileRef, Sent } from "../channels/channel.ts";
import type {
    Memory,
    Outgoing,
    QueuedNotice,
    Result,
    RunEvent,
    RunRecord,
    RunRow,
    Store,
    ThreadInfo,
    ThreadMessage,
    Unfinished,
    Wait,
    WaitRow,
} from "./store.ts";

// The store boundary: what the runtime saves must be plain JSON, and what a store gives back must
// have the shape the runtime wrote. A custom store that returns Dates, drops fields or mixes up
// rows fails here with code `invalid_record` instead of deep inside a run.
type Fields = Record<string, unknown>;
class Check {
    readonly what: string;
    readonly value: Fields;
    constructor(what: string, value: Fields) {
        this.what = what;
        this.value = value;
    }
    fail(field: string, expected: string): never {
        throw new AgentkitError(
            "invalid_record",
            `Store returned ${this.what} with ${field} that isn't ${expected}`,
        );
    }
    string(field: string, optional = false) {
        const v = this.value[field];
        if (typeof v === "string" || (optional && v === undefined)) return this;
        return this.fail(field, "a string");
    }
    count(field: string) {
        const v = this.value[field];
        if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return this;
        return this.fail(field, "a whole number");
    }
    number(field: string) {
        const v = this.value[field];
        if (typeof v === "number" && Number.isFinite(v)) return this;
        return this.fail(field, "a number");
    }
    oneOf(field: string, values: readonly unknown[], optional = false) {
        const v = this.value[field];
        if (values.includes(v) || (optional && v === undefined)) return this;
        return this.fail(field, "one of " + values.join(", "));
    }
    list(field: string, optional = false) {
        const v = this.value[field];
        if (Array.isArray(v) || (optional && v === undefined)) return this;
        return this.fail(field, "a list");
    }
    // An object whose values are all strings, such as a channel's place.
    strings(field: string, optional = false) {
        const v = this.value[field];
        if (optional && v === undefined) return this;
        if (isObject(v) && Object.values(v).every((x) => typeof x === "string")) return this;
        return this.fail(field, "an object of strings");
    }
    object(field: string, optional = false) {
        const v = this.value[field];
        if (isObject(v) || (optional && v === undefined)) return this;
        return this.fail(field, "an object");
    }
}
const isObject = (v: unknown): v is Fields =>
    typeof v === "object" && v !== null && !Array.isArray(v);
function check(what: string, value: unknown) {
    if (!isObject(value))
        throw new AgentkitError("invalid_record", `Store returned ${what} that isn't an object`);
    return new Check(what, value);
}
const STATUSES = ["done", "waiting", "limit", "stopped", "failed"] as const;
const WAIT_STATUSES = ["open", "approved", "declined", "answered", "expired", "cancelled"] as const;
function actor(what: string, value: unknown) {
    check(what, value).string("workspace").string("user");
}
function usage(what: string, value: unknown) {
    check(what, value).number("input").number("output");
}
function result(value: unknown): Result {
    const c = check("a result", value).oneOf("status", STATUSES).string("text").number("cost");
    c.list("waits").string("error", true);
    usage("a result's usage", c.value.usage);
    if (c.value.code !== undefined && !isCode(c.value.code)) c.fail("code", "an error code");
    (c.value.waits as unknown[]).forEach(wait);
    return value as Result;
}
function wait(value: unknown): Wait {
    check("a wait", value)
        .string("id")
        .string("run")
        .string("workspace")
        .string("askedBy")
        .string("callId")
        .string("tool")
        .string("connection", true)
        .string("expires")
        .oneOf("kind", ["approval", "question", "connection"])
        .oneOf("effect", ["read", "write", "send", "pay", "delete"])
        .oneOf("status", WAIT_STATUSES);
    return value as Wait;
}
// A model turn in a run's transcript. Blocks keep the provider's own fields, so only the type and
// the fields the adapters read back are checked: `origin` and `signature` are strings when set.
function turn(value: unknown) {
    const c = check("a model turn", value).oneOf("role", ["user", "assistant"]).list("content");
    for (const block of c.value.content as unknown[])
        check("a content block", block)
            .string("type")
            .string("origin", true)
            .string("signature", true);
}
function record(value: unknown): RunRecord {
    const c = check("a run", value)
        .string("id")
        .string("agent")
        .string("input")
        .string("created")
        .string("thread", true)
        .oneOf("audience", ["private", "shared"], true)
        .string("origin", true)
        .object("via", true)
        .list("files", true)
        .string("app", true)
        .string("system", true)
        .string("modelId", true)
        .string("schedule", true)
        .object("reviewed", true)
        .list("recalled", true)
        .list("history", true)
        .count("version")
        .count("seq")
        .list("waits")
        .object("state")
        .object("result", true)
        .object("child", true);
    if (c.value.reviewed !== undefined) check("reviewed output", c.value.reviewed).string("callId");
    if (c.value.history !== undefined)
        for (const source of c.value.history as unknown[])
            check("historical reply", source).string("run").count("message").count("block");
    if (c.value.recalled !== undefined)
        for (const note of c.value.recalled as unknown[])
            check("a recalled memory", note).string("author").string("text");
    actor("a run's scope", c.value.scope);
    const state = check("a run's state", c.value.state)
        .list("messages")
        .list("pending")
        .list("results")
        .count("steps")
        .count("model")
        .number("cost");
    usage("a run's usage", state.value.usage);
    (state.value.messages as unknown[]).forEach(turn);
    (c.value.waits as unknown[]).forEach(wait);
    if (c.value.result !== undefined) result(c.value.result);
    if (c.value.child !== undefined) record(c.value.child);
    if (c.value.via !== undefined) home("a run's via", c.value.via);
    if (c.value.files !== undefined) (c.value.files as unknown[]).forEach(file);
    return value as RunRecord;
}
function home(what: string, value: unknown) {
    check(what, value).string("channel").strings("place");
}
function file(value: unknown): FileRef {
    check("a file", value).string("name").string("mime").string("url", true).string("id", true);
    return value as FileRef;
}
// What a channel's send made, kept so a later message can edit it.
export function sent(value: unknown): Sent {
    const c = check("a sent message", value).list("ids");
    if (!(c.value.ids as unknown[]).every((id) => typeof id === "string")) c.fail("ids", "strings");
    return value as Sent;
}
function row(value: unknown): RunRow {
    const c = check("a run row", value)
        .string("id")
        .string("agent")
        .string("created")
        .string("thread", true)
        .oneOf("status", [...STATUSES, "running"])
        .number("cost");
    actor("a run row's scope", c.value.scope);
    usage("a run row's usage", c.value.usage);
    if (c.value.result !== undefined) result(c.value.result);
    return value as RunRow;
}
function event(value: unknown): RunEvent {
    check("an event", value).string("type").string("run").count("seq").string("at").string("agent");
    return value as RunEvent;
}
function waitRow(value: unknown): WaitRow {
    const c = check("a wait row", value)
        .string("app", true)
        .string("created")
        .string("thread", true);
    actor("a wait row's scope", c.value.scope);
    wait(c.value.wait);
    return value as WaitRow;
}
function message(value: unknown): ThreadMessage {
    check("a message", value)
        .string("id")
        .oneOf("role", ["user", "assistant"])
        .string("author")
        .string("text")
        .string("run", true)
        .string("at")
        .list("files", true);
    ((value as ThreadMessage).files ?? []).forEach(file);
    return value as ThreadMessage;
}
function thread(value: unknown): ThreadInfo {
    check("a thread", value)
        .string("id")
        .oneOf("audience", ["private", "shared"])
        .list("participants")
        .string("holder", true)
        .string("handedOff", true)
        .string("channel", true)
        .strings("place", true);
    return value as ThreadInfo;
}
function memory(value: unknown): Memory {
    check("a memory", value)
        .string("id")
        .oneOf("per", ["user", "agent", "workspace"])
        .string("owner")
        .string("author")
        .string("text")
        .number("importance")
        .string("updated");
    return value as Memory;
}
function unfinished(value: unknown): Unfinished {
    const c = check("an unfinished run", value)
        .string("id")
        .string("agent")
        .string("app", true)
        .string("owner", true)
        .list("waits")
        .oneOf("status", ["running", "waiting"]);
    actor("an unfinished run's scope", c.value.scope);
    (c.value.waits as unknown[]).forEach(wait);
    return value as Unfinished;
}
function outgoing(value: unknown): Outgoing {
    const c = check("an outbox entry", value)
        .string("run")
        .count("seq")
        .count("attempts")
        .oneOf("due", [true, false])
        .string("created");
    actor("an outbox entry's scope", c.value.scope);
    return value as Outgoing;
}
function queuedNotice(value: unknown): QueuedNotice {
    const c = check("a notice", value)
        .string("id")
        .string("thread")
        .string("text")
        .string("app", true)
        .oneOf("audience", ["private", "shared"])
        .oneOf("keyword", ["stop", "start", "help"], true)
        .count("attempts");
    actor("a notice's scope", c.value.scope);
    return value as QueuedNotice;
}
const all =
    <T>(fn: (value: unknown) => T) =>
    (values: unknown): T[] => {
        if (!Array.isArray(values))
            throw new AgentkitError("invalid_record", "Store returned a list that isn't a list");
        return values.map(fn);
    };
const maybe =
    <T>(fn: (value: unknown) => T) =>
    (value: unknown): T | undefined =>
        value === undefined ? undefined : fn(value);

// Wraps a store so every run, event and row crosses the boundary checked.
export function guard(store: Store): Store {
    return {
        usage: (scope, filter) => store.usage(scope, filter),
        delivered: (run, seq) => store.delivered(run, seq),
        undelivered: (run, seq, failure) => store.undelivered(run, seq, failure),
        async enqueue(n) {
            jsonText(n, "Notice", "invalid_record", true);
            return store.enqueue(n);
        },
        notices: async (filter) => all(queuedNotice)(await store.notices(filter)),
        noticed: (id, failure) => store.noticed(id, failure),
        watch: (run, fn) => store.watch(run, fn),
        redact: (scope, run, events) => store.redact(scope, run, events),
        revise: (owner, id, change) => store.revise(owner, id, change),
        read: (scope, key) => store.read(scope, key),
        update: (scope, key, change) => store.update(scope, key, change),
        serial: (workspace, key, fn, options) => store.serial(workspace, key, fn, options),
        beat: (instance, at) => store.beat(instance, at),
        alive: (since) => store.alive(since),
        erase: (scope) => store.erase(scope),
        get: async (scope, id) => maybe(record)(await store.get(scope, id)),
        list: async (scope, filter) => all(row)(await store.list(scope, filter)),
        async save(r, events, deliver) {
            jsonText(r, "Run record", "invalid_record", true);
            if (events) jsonText(events, "Run events", "invalid_record", true);
            return store.save(r, events, deliver);
        },
        waits: async (workspace, query) => all(waitRow)(await store.waits(workspace, query)),
        wait: async (workspace, id) => maybe(waitRow)(await store.wait(workspace, id)),
        unfinished: async () => all(unfinished)(await store.unfinished()),
        outbox: async (filter) => all(outgoing)(await store.outbox(filter)),
        events: async (scope, run, options) => all(event)(await store.events(scope, run, options)),
        ...(store.resumeThread ? { resumeThread: store.resumeThread.bind(store) } : {}),
        thread: async (owner, id) => maybe(thread)(await store.thread(owner, id)),
        async open(scope, id, audience, place) {
            jsonText(place, "Thread place", "invalid_record", true);
            return thread(await store.open(scope, id, audience, place));
        },
        threads: async (owner) => all(thread)(await store.threads(owner)),
        messages: async (owner, id, options) =>
            all(message)(await store.messages(owner, id, options)),
        memories: async (owner) => all(memory)(await store.memories(owner)),
        async remember(owner, m) {
            jsonText(m, "Memory", "invalid_record", true);
            return store.remember(owner, m);
        },
        async append(scope, id, audience, m, handoff, previousId) {
            jsonText(m, "Thread message", "invalid_record", true);
            return store.append(scope, id, audience, m, handoff, previousId);
        },
    };
}
