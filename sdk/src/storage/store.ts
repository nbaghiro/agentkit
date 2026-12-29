import { randomUUID } from "node:crypto";
import type { Journal } from "../workflows/workflow.ts";
import type {
    Actor,
    Scope,
    State,
    Usage,
    Effect,
    EngineInput,
    Message,
    Stop,
} from "../core/engine.ts";
import { addUsage } from "../core/engine.ts";
import { AgentkitError, type ErrorCode } from "../core/errors.ts";
import { toJson } from "../core/json.ts";
import type { FileRef, Json, Keyword, Place } from "../channels/channel.ts";

declare const brand: unique symbol;
// A string the SDK made for one purpose, so a run id can't be passed where a wait id belongs.
// Any string still goes in where the API takes an id from outside, such as a URL parameter.
export type Brand<T, B extends string> = T & { readonly [brand]: B };
export type RunId = Brand<string, "RunId">;
export type WaitId = Brand<string, "WaitId">;
export const newRunId = () => randomUUID() as RunId;
export const newWaitId = () => randomUUID() as WaitId;

export type WaitStatus = "open" | "approved" | "declined" | "answered" | "expired" | "cancelled";
type WaitBase = {
    id: WaitId;
    run: RunId;
    workspace: string;
    askedBy: string;
    callId: string;
    tool: string;
    effect: Effect;
    input: unknown;
    expires: string;
    status: WaitStatus;
    answer?: { by: string; at: string; value?: unknown };
};
export type ApprovalWait = WaitBase & {
    kind: "approval";
    connection?: string;
    // A reviewer label that `approvers` resolves; without it only the asker answers.
    approvers?: string;
    // Set when the approval reviews a tool's output or the agent's reply, not a call.
    review?: "output" | "reply";
    // The asker chose to remember this approval as a grant.
    remember?: boolean;
};
export type QuestionWait = WaitBase & {
    kind: "question";
    approvers?: undefined;
    review?: undefined;
    remember?: undefined;
};
export type ConnectionWait = WaitBase & {
    kind: "connection";
    approvers?: undefined;
    review?: undefined;
    remember?: undefined;
};
export type Wait = ApprovalWait | QuestionWait | ConnectionWait;

type Ended = { text: string; usage: Usage; cost: number; waits: Wait[] };
export type Result<O = unknown> = Ended &
    (
        | {
              status: "done";
              // The validated value for an agent with `output`, the reply text otherwise, or a
              // workflow's return. Absent after a handoff.
              output?: O;
              code?: undefined;
              error?: undefined;
          }
        | { status: "waiting"; output?: undefined; code?: undefined; error?: undefined }
        | { status: "limit" | "failed"; code: ErrorCode; error: string; output?: undefined }
        | { status: "stopped"; code?: ErrorCode; error?: string; output?: undefined }
    );
export type CheckStage = "beforeTool" | "afterTool" | "beforeReply";
export type EventData =
    | { type: "start"; model: string }
    | { type: "text"; delta: string }
    | { type: "thinking"; delta: string }
    | { type: "call"; callId: string; name: string; input: unknown }
    | { type: "progress"; callId: string; data: unknown }
    // `ms` is how long the tool ran, 0 when it didn't run.
    | { type: "result"; callId: string; output: unknown; error: boolean; ms: number }
    | {
          type: "check";
          stage: CheckStage;
          name: string;
          decision: "allow" | "ask" | "block";
          reason?: string;
      }
    | { type: "wait"; wait: Wait }
    | { type: "handoff"; to: string; note: string }
    // Something a tool or the agent shows people, by a widget's name. `callId` names the tool call.
    | { type: "widget"; name: string; data: Json; callId?: string }
    | { type: "step"; model: string; stop: Stop; usage: Usage; cost: number; ms: number }
    // With willRetry, drop text and thinking streamed since the last step: the call starts over.
    | { type: "error"; code: ErrorCode; message: string; willRetry?: true }
    | { type: "memory"; action: "add" | "delete"; id: string }
    // Only with `tracePrompts`.
    | { type: "prompt"; system: string; messages: Message[]; tools: string[] }
    | { type: "done"; result: Result };
export type RunEvent = EventData & {
    run: RunId;
    seq: number;
    at: string;
    agent: string;
    parent?: RunId;
};
export type EventType = RunEvent["type"];
export type Audience = "private" | "shared";
export type MemoryScope = "user" | "agent" | "workspace";
export type Memory = {
    id: string;
    per: MemoryScope;
    owner: string;
    author: string;
    text: string;
    importance: number;
    updated: string;
};
export type ThreadMessage = {
    id: string;
    role: "user" | "assistant";
    // A person's user id, or the agent's name for a reply.
    author: string;
    text: string;
    files?: FileRef[];
    run?: RunId;
    at: string;
};
export type ThreadInfo = {
    id: string;
    audience: Audience;
    participants: string[];
    holder?: string;
    // A human handoff stops the agent from answering.
    handedOff?: string;
    channel?: string;
    place?: Place;
};
export type Home = { channel: string; place: Place };
export type Handoff = { to: string; note: string; person: boolean };
// Store adapters must round-trip the complete JSON record, including fields added in later versions.
export type RunRecord = {
    id: RunId;
    scope: Actor;
    agent: string;
    input: string;
    thread?: string;
    audience?: Audience;
    origin?: string;
    // Set when a person continued a thread of another channel from this one, such as the web
    // page of an SMS conversation: the reply goes back where the message came from.
    via?: Home;
    files?: FileRef[];
    // The app whose runtime started the run: only runtimes of that app recover or deliver it.
    app?: string;
    // The system prompt, fixed when the run starts so every model call sends the same one.
    system?: string;
    schedule?: string;
    reviewed?: { callId: string; shown: unknown };
    recalled?: { author: string; text: string }[];
    history?: { run: RunId; message: number; block: number }[];
    handoff?: Handoff;
    reply?: Result["status"];
    replyCode?: ErrorCode;
    // The model was already asked once to fix an answer that didn't match `output`.
    retried?: boolean;
    parent?: RunId;
    follow?: boolean;
    child?: RunRecord;
    checkpoint?: EngineInput;
    dispatching?: { id: string; safe: boolean };
    resumed?: Wait;
    timer?: { id: string; at: number };
    // The in-process runtime executing the run, so a restart can tell its runs were cut off.
    owner?: string;
    // The durable job that should be running, so a job that was never submitted is found.
    queued?: { version: number; at: string };
    context?: unknown;
    created: string;
    modelId?: string;
    state: State;
    workflow?: Journal;
    // The sequence number of the last event this run recorded, 0 before the first. Events
    // live in the store's event log, not in the record.
    seq: number;
    // Open waits, and settled ones until the run resumes past them.
    waits: Wait[];
    result?: Result;
    version: number;
};
export type RunStatus = Result["status"] | "running";
// What listings show: never the state, journal or events.
export type RunRow = {
    id: RunId;
    scope: Actor;
    agent: string;
    thread?: string;
    created: string;
    status: RunStatus;
    result?: Result;
    usage: Usage;
    cost: number;
};
// Newest first. `before` is the id of the last run of the previous page.
export type RunFilter = {
    app?: string;
    thread?: string;
    agent?: string;
    status?: RunStatus;
    before?: string;
    limit?: number;
};
export type WaitRow = { app?: string; wait: Wait; scope: Actor; thread?: string; created: string };
export type Unfinished = Pick<
    RunRecord,
    "id" | "scope" | "agent" | "app" | "owner" | "queued" | "timer"
> & {
    status: RunStatus;
    waits: Wait[];
};
export type Outgoing = {
    run: RunId;
    seq: number;
    scope: Actor;
    attempts: number;
    due: boolean;
    created: string;
};
// Outbox entries in (run, seq) order after `after`: those due now, or with `run` or `thread`
// every live entry of that run or of the thread's runs, due or not, so their order can be kept.
// `app` keeps those of one app's runs ("" for runs with no app).
export type OutboxFilter = {
    owner?: Actor;
    run?: string;
    thread?: string;
    app?: string;
    after?: { run: string; seq: number };
};
// A message a channel handler sends itself, such as the reply to STOP, kept until delivered.
export type Notice = {
    id: string;
    scope: Actor;
    app?: string;
    thread: string;
    audience: Audience;
    text: string;
    // The keyword this notice answers, so it goes out even after an opt-out.
    keyword?: Keyword;
};
export type QueuedNotice = Notice & { attempts: number };
export type NoticeFilter = { id?: string; app?: string; after?: string };
// Waits in a workspace: open ones by default, or those in one status.
export type WaitQuery = {
    app?: string;
    id?: string;
    status?: WaitStatus;
    // Settled history narrows candidates before paging. Reviewer access is still checked by the runtime.
    actor?: string;
    thread?: string;
    kind?: Wait["kind"];
    before?: { created: string; run: string; id: string };
};
export type UsageFilter = { app?: string; agent?: string; from?: string; to?: string };
/**
 * Where the runtime keeps runs, events, waits, threads, memories and small values. `memoryStore`
 * and `postgres` implement it; a custom store must pass the same contract (see store.test.ts).
 * Every value it is given is JSON: give it back as JSON, never as Dates or class instances. The
 * runtime checks what it reads and fails with code `invalid_record` when a field is wrong.
 * This interface is for adapter authors and may change in a minor version before 1.0.
 */
export interface Store {
    // A scope with no user reads every run in the workspace.
    get(scope: Scope, id: string): Promise<RunRecord | undefined>;
    list(scope: Scope, filter?: RunFilter): Promise<RunRow[]>;
    // Writes the record if its `version` still matches, with the events it recorded since the
    // last save, in one step. `deliver` names those of the events (by seq) to keep in the outbox
    // until `delivered` is called. False when someone else changed the run.
    save(record: RunRecord, events?: RunEvent[], deliver?: number[]): Promise<boolean>;
    usage(scope: Scope, filter?: UsageFilter): Promise<Usage & { cost: number }>;
    // Waits in a workspace, oldest run first: open ones, or the newest 500 in `status`.
    waits(workspace: string, query?: WaitQuery): Promise<WaitRow[]>;
    wait(workspace: string, id: string): Promise<WaitRow | undefined>;
    // Runs still going or waiting on a person, in every workspace, for recovery after a restart.
    unfinished(): Promise<Unfinished[]>;
    // Events to deliver, at most 100 (see OutboxFilter).
    outbox(filter?: OutboxFilter): Promise<Outgoing[]>;
    delivered(run: string, seq: number): Promise<void>;
    // Records a failed attempt: tried again from `retry`, or kept as dead with no `retry`.
    // A failure with `hold` waits until `retry` without counting as an attempt.
    undelivered(
        run: string,
        seq: number,
        failure: { error: string; retry?: string; hold?: boolean },
    ): Promise<void>;
    // Keeps a notice until it is delivered. A notice with an id already kept is ignored.
    enqueue(notice: Notice): Promise<void>;
    notices(filter?: NoticeFilter): Promise<QueuedNotice[]>;
    noticed(id: string, failure?: { error: string; retry?: string }): Promise<void>;
    events(
        scope: Scope,
        run: string,
        options?: { after?: number; limit?: number },
    ): Promise<RunEvent[]>;
    // Calls `fn` after events of `run` are saved: in this process, or for Postgres in any.
    watch(run: string, fn: () => void): () => void;
    // Replaces stored events of a run, for erasure.
    redact(scope: Actor, run: string, events: RunEvent[]): Promise<void>;
    // Threads belong to a person (private) or to the workspace's user "" (shared).
    resumeThread?(owner: Actor, id: string, team: string): Promise<boolean>;
    thread(owner: Actor, id: string): Promise<ThreadInfo | undefined>;
    threads(owner: Actor): Promise<ThreadInfo[]>;
    // Creates a channel's thread with its home, adding `scope.user` as a participant, or returns
    // the existing one. A thread with no channel yet gets this one. Throws if a thread with that
    // id has the other audience.
    open(scope: Actor, id: string, audience: Audience, home: Home): Promise<ThreadInfo>;
    // Adds a message by `scope.user` to their private thread or the workspace's shared one,
    // creating it. Throws if a thread with that id has the other audience.
    append(
        scope: Actor,
        thread: string,
        audience: Audience,
        message: ThreadMessage,
        handoff?: Handoff,
        previousId?: string,
    ): Promise<ThreadMessage | void>;
    messages(
        owner: Actor,
        thread: string,
        options?: { before?: string; limit?: number },
    ): Promise<ThreadMessage[]>;
    memories(owner: Actor): Promise<Memory[]>;
    remember(owner: Actor, memory: Memory): Promise<void>;
    // A null change deletes the memory.
    revise(
        owner: Actor,
        id: string,
        change: { text: string; updated: string } | null,
    ): Promise<boolean>;
    read<T>(scope: Actor, key: string): Promise<T | undefined>;
    // Changes one value under a lock, so concurrent changes to a key apply one after another.
    update<T>(
        scope: Actor,
        key: string,
        change: (value: T | undefined) => T | undefined,
    ): Promise<T | undefined>;
    // Runs `fn` while holding a named lock, first come first served. Waiting ends with the
    // signal's reason when it aborts. The signal `fn` gets aborts if the lock is lost, such as
    // when renewing it failed for too long, so the holder stops before writing again.
    serial<T>(
        workspace: string,
        key: string,
        fn: (held: AbortSignal) => Promise<T>,
        options?: { signal?: AbortSignal },
    ): Promise<T>;
    // In-process runtimes record that they're alive, so another can recover their runs. A
    // closing runtime writes 0.
    beat(instance: string, at: number): Promise<void>;
    alive(since: number): Promise<string[]>;
    // Deletes a person's runs, events, private threads, memories and values, and in shared
    // threads their messages, the replies of their runs and their place as a participant.
    erase(scope: Actor): Promise<void>;
}
export function sameScope(a: Actor, b: Actor) {
    return a.workspace === b.workspace && a.user === b.user;
}
export const SHARED = "";
export const statusOf = (r: RunRecord): RunStatus => r.result?.status ?? "running";
export const unfinishedStatus = (s: RunStatus) => s === "running" || s === "waiting";
export const openWaits = (r: Pick<RunRecord, "waits">) =>
    r.waits.filter((w) => w.status === "open");
export function totals(r: RunRecord) {
    let { usage, cost } = r.state;
    for (let child = r.child; child; child = child.child) {
        usage = addUsage(usage, child.state.usage);
        cost += child.state.cost;
    }
    return { usage, cost };
}
export function rowOf(r: RunRecord): RunRow {
    return {
        id: r.id,
        scope: r.scope,
        agent: r.agent,
        ...(r.thread === undefined ? {} : { thread: r.thread }),
        created: r.created,
        status: statusOf(r),
        ...(r.result ? { result: r.result } : {}),
        ...totals(r),
    };
}
export function pageSize(limit: number | undefined, fallback: number, max: number) {
    if (limit === undefined) return fallback;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > max)
        throw new AgentkitError(
            "invalid_input",
            `Invalid limit ${JSON.stringify(limit)}: use 1 to ${max}`,
        );
    return limit;
}
export const RUN_PAGE = 50;
export const OUTBOX_PAGE = 100;
export const SETTLED_PAGE = 500;
export const MAX_RUN_PAGE = 500;
export const EVENT_PAGE = 1000;
function within(scope: Scope, run: Pick<RunRecord, "scope">) {
    return (
        scope.workspace === run.scope.workspace &&
        (scope.user === undefined || scope.user === run.scope.user)
    );
}
const newest = (a: RunRecord, b: RunRecord) =>
    b.created.localeCompare(a.created) || b.id.localeCompare(a.id);
export async function settled(promise: Promise<unknown>, signal?: AbortSignal) {
    if (!signal) {
        await promise.catch(() => undefined);
        return;
    }
    signal.throwIfAborted();
    const aborted = Promise.withResolvers<never>();
    const stop = () => aborted.reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    try {
        await Promise.race([promise.catch(() => undefined), aborted.promise]);
    } finally {
        signal.removeEventListener("abort", stop);
    }
}
function audienceFixed() {
    return new AgentkitError("invalid_input", "Thread audience is fixed");
}
function failed(
    p: { attempts: number; next: number; dead?: string },
    f: { error: string; retry?: string; hold?: boolean },
) {
    if (!f.hold) p.attempts++;
    if (f.retry === undefined) p.dead = f.error;
    else p.next = Date.parse(f.retry);
}
// Keeps data as JSON, as Postgres does, so code that works here works there.
export function memoryStore(): Store {
    const runs = new Map<string, RunRecord>();
    const log = new Map<string, RunEvent[]>();
    const watchers = new Map<string, Set<() => void>>();
    const buckets = new Map<string, unknown>();
    const threads = new Map<string, { info: ThreadInfo; messages: ThreadMessage[] }>();
    const notes = new Map<string, Memory[]>();
    const queues = new Map<string, Promise<void>>();
    const beats = new Map<string, number>();
    // Waits the runs have moved past, kept so a late answer can say who answered.
    const settledWaits = new Map<string, WaitRow>();
    type Pending = { attempts: number; next: number; dead?: string };
    const outgoing = new Map<string, Map<number, Pending>>();
    const queued = new Map<string, { notice: Notice; pending: Pending }>();
    const at = (...parts: string[]) => JSON.stringify(parts);
    const threadKey = (owner: Actor, id: string) => at(owner.workspace, owner.user, id);
    const shared = (workspace: string): Actor => ({ workspace, user: SHARED });
    const copy = <T>(value: T): T => structuredClone(value);
    return {
        async get(scope, id) {
            const run = runs.get(id);
            return run && within(scope, run) ? copy(run) : undefined;
        },
        async list(scope, filter = {}) {
            const limit = pageSize(filter.limit, RUN_PAGE, MAX_RUN_PAGE);
            let rows = Array.from(runs.values())
                .filter(
                    (r) =>
                        within(scope, r) &&
                        (filter.app === undefined || (r.app ?? "") === filter.app) &&
                        (filter.thread === undefined || r.thread === filter.thread) &&
                        (!filter.agent || r.agent === filter.agent) &&
                        (!filter.status || statusOf(r) === filter.status),
                )
                .sort(newest);
            if (filter.before !== undefined) {
                const cursor = runs.get(filter.before);
                if (!cursor || !within(scope, cursor)) return [];
                rows = rows.filter((r) => newest(cursor, r) < 0);
            }
            return rows.slice(0, limit).map((r) => copy(rowOf(r)));
        },
        async save(record, events = [], deliver) {
            const existing = runs.get(record.id);
            if (
                (existing?.version ?? 0) !== record.version ||
                (existing && !sameScope(existing.scope, record.scope))
            )
                return false;
            const stored = toJson({ ...record, version: record.version + 1 }, "Run record");
            const added = toJson(events, "Run events");
            const previous = log.get(record.id) ?? [];
            let last = previous.at(-1)?.seq ?? 0;
            for (const e of added) {
                if (e.seq <= last)
                    throw new AgentkitError("conflict", `Event ${e.seq} of "${record.id}" exists`);
                last = e.seq;
            }
            runs.set(record.id, stored);
            for (const w of stored.waits)
                if (w.status !== "open")
                    settledWaits.set(w.id, {
                        wait: copy(w),
                        scope: stored.scope,
                        ...(stored.app ? { app: stored.app } : {}),
                        created: stored.created,
                        ...(stored.thread === undefined ? {} : { thread: stored.thread }),
                    });
            if (deliver?.length) {
                const seqs = outgoing.get(record.id) ?? new Map<number, Pending>();
                for (const seq of deliver)
                    if (!seqs.has(seq)) seqs.set(seq, { attempts: 0, next: 0 });
                outgoing.set(record.id, seqs);
            }
            if (added.length) {
                log.set(record.id, [...previous, ...added]);
                for (const fn of watchers.get(record.id) ?? []) fn();
            }
            return true;
        },
        async usage(scope, filter = {}) {
            let usage: Usage = { input: 0, output: 0 },
                cost = 0;
            for (const r of runs.values()) {
                if (
                    !within(scope, r) ||
                    (filter.app !== undefined && (r.app ?? "") !== filter.app) ||
                    (filter.agent && r.agent !== filter.agent) ||
                    (filter.from && Date.parse(r.created) < Date.parse(filter.from)) ||
                    (filter.to && Date.parse(r.created) >= Date.parse(filter.to))
                )
                    continue;
                const spent = totals(r);
                usage = addUsage(usage, spent.usage);
                cost += spent.cost;
            }
            return { ...usage, cost };
        },
        async waits(workspace, query = {}) {
            const { id, status = "open" } = query;
            if (status !== "open") {
                const compare = (
                    row: WaitRow,
                    other: { created: string; run: string; id: string },
                ) =>
                    row.created.localeCompare(other.created) ||
                    row.wait.run.localeCompare(other.run) ||
                    row.wait.id.localeCompare(other.id);
                return Array.from(settledWaits.values())
                    .filter(
                        (row) =>
                            row.wait.workspace === workspace &&
                            (query.app === undefined || (row.app ?? "") === query.app) &&
                            row.wait.status === status &&
                            (query.thread === undefined || row.thread === query.thread) &&
                            (query.kind === undefined || row.wait.kind === query.kind) &&
                            (query.actor === undefined ||
                                row.scope.user === query.actor ||
                                !!row.wait.approvers) &&
                            (!query.before || compare(row, query.before) < 0) &&
                            (id === undefined || row.wait.id === id),
                    )
                    .sort((a, b) =>
                        compare(a, { created: b.created, run: b.wait.run, id: b.wait.id }),
                    )
                    .slice(-SETTLED_PAGE)
                    .map(copy);
            }
            return Array.from(runs.values())
                .filter(
                    (r) =>
                        r.scope.workspace === workspace &&
                        (query.app === undefined || (r.app ?? "") === query.app),
                )
                .sort((a, b) => -newest(a, b))
                .flatMap((r) =>
                    openWaits(r)
                        .filter((w) => id === undefined || w.id === id)
                        .map((w) => ({
                            wait: copy(w),
                            ...(r.app ? { app: r.app } : {}),
                            scope: r.scope,
                            created: r.created,
                            ...(r.thread === undefined ? {} : { thread: r.thread }),
                        })),
                );
        },
        async wait(workspace, id) {
            for (const r of runs.values()) {
                const w = r.scope.workspace === workspace && r.waits.find((x) => x.id === id);
                if (w && w.status === "open")
                    return copy({
                        wait: w,
                        ...(r.app ? { app: r.app } : {}),
                        scope: r.scope,
                        created: r.created,
                        ...(r.thread === undefined ? {} : { thread: r.thread }),
                    });
            }
            const settled = settledWaits.get(id);
            return settled?.wait.workspace === workspace ? copy(settled) : undefined;
        },
        async outbox(filter = {}) {
            const rows: Outgoing[] = [];
            const now = Date.now();
            const { after } = filter;
            const every = filter.run !== undefined || filter.thread !== undefined;
            for (const [id, seqs] of outgoing) {
                const r = runs.get(id);
                if (
                    !r ||
                    (filter.run !== undefined && id !== filter.run) ||
                    (filter.thread !== undefined && r.thread !== filter.thread) ||
                    (filter.owner &&
                        (r.scope.workspace !== filter.owner.workspace ||
                            (r.audience === "shared" ? SHARED : r.scope.user) !==
                                filter.owner.user)) ||
                    (filter.app !== undefined && (r.app ?? "") !== filter.app)
                )
                    continue;
                for (const [seq, p] of seqs)
                    if (
                        !p.dead &&
                        (every || p.next <= now) &&
                        (!after || id > after.run || (id === after.run && seq > after.seq))
                    )
                        rows.push({
                            run: r.id,
                            seq,
                            scope: r.scope,
                            attempts: p.attempts,
                            due: p.next <= now,
                            created: r.created,
                        });
            }
            rows.sort((a, b) => a.run.localeCompare(b.run) || a.seq - b.seq);
            return copy(rows.slice(0, OUTBOX_PAGE));
        },
        async delivered(run, seq) {
            const seqs = outgoing.get(run);
            seqs?.delete(seq);
            if (seqs && !seqs.size) outgoing.delete(run);
        },
        async undelivered(run, seq, failure) {
            const p = outgoing.get(run)?.get(seq);
            if (p) failed(p, failure);
        },
        async enqueue(notice) {
            if (!queued.has(notice.id))
                queued.set(notice.id, {
                    notice: toJson(notice, "Notice"),
                    pending: { attempts: 0, next: 0 },
                });
        },
        async notices(filter = {}) {
            const now = Date.now();
            return copy(
                Array.from(queued.values())
                    .filter(
                        ({ notice: n, pending: p }) =>
                            !p.dead &&
                            p.next <= now &&
                            (filter.id === undefined || n.id === filter.id) &&
                            (filter.app === undefined || (n.app ?? "") === filter.app) &&
                            (filter.after === undefined || n.id > filter.after),
                    )
                    .sort((a, b) => (a.notice.id < b.notice.id ? -1 : 1))
                    .slice(0, OUTBOX_PAGE)
                    .map(({ notice, pending }) => ({ ...notice, attempts: pending.attempts })),
            );
        },
        async noticed(id, failure) {
            const entry = queued.get(id);
            if (!entry) return;
            if (failure) failed(entry.pending, failure);
            else queued.delete(id);
        },
        async unfinished() {
            return Array.from(runs.values())
                .filter((r) => unfinishedStatus(statusOf(r)))
                .map((r) =>
                    copy({
                        id: r.id,
                        scope: r.scope,
                        agent: r.agent,
                        status: statusOf(r),
                        waits: openWaits(r),
                        ...(r.app ? { app: r.app } : {}),
                        ...(r.owner ? { owner: r.owner } : {}),
                        ...(r.queued ? { queued: r.queued } : {}),
                        ...(r.timer ? { timer: r.timer } : {}),
                    }),
                );
        },
        async events(scope, run, options = {}) {
            const limit = pageSize(options.limit, EVENT_PAGE, EVENT_PAGE);
            const r = runs.get(run);
            if (!r || !within(scope, r)) return [];
            const after = options.after ?? 0;
            return copy((log.get(run) ?? []).filter((e) => e.seq > after).slice(0, limit));
        },
        watch(run, fn) {
            const set = watchers.get(run) ?? new Set();
            watchers.set(run, set);
            const once = () => fn();
            set.add(once);
            return () => {
                set.delete(once);
                if (!set.size) watchers.delete(run);
            };
        },
        async redact(scope, run, events) {
            const r = runs.get(run);
            const stored = log.get(run);
            if (!r || !stored || !sameScope(scope, r.scope)) return;
            const changed = new Map(toJson(events, "Run events").map((e) => [e.seq, e]));
            for (const event of changed.values()) {
                if (event.type !== "wait" || event.wait.review !== "output") continue;
                const row = settledWaits.get(event.wait.id);
                if (row?.wait.run === run && row.wait.status === event.wait.status)
                    row.wait.input = copy(event.wait.input);
            }
            if (r.thread) {
                const owner = r.audience === "shared" ? shared(scope.workspace) : scope;
                const reply = threads
                    .get(threadKey(owner, r.thread))
                    ?.messages.find((m) => m.role === "assistant" && m.run === run);
                if (reply)
                    for (const event of changed.values())
                        if (
                            event.type === "done" &&
                            !event.parent &&
                            event.result.text &&
                            stored.some((s) => s.seq === event.seq)
                        )
                            reply.text = event.result.text;
            }
            log.set(
                run,
                stored.map((e) => changed.get(e.seq) ?? e),
            );
        },
        async resumeThread(owner, id, team) {
            const info = threads.get(threadKey(owner, id))?.info;
            if (!info || info.handedOff !== team) return false;
            delete info.handedOff;
            return true;
        },
        async thread(owner, id) {
            const t = threads.get(threadKey(owner, id));
            return t && copy(t.info);
        },
        async threads(owner) {
            const prefix = at(owner.workspace, owner.user).slice(0, -1) + ",";
            return Array.from(threads.entries())
                .filter(([k]) => k.startsWith(prefix))
                .map(([, t]) => copy(t.info));
        },
        async open(scope, id, audience, home) {
            const owner = audience === "shared" ? shared(scope.workspace) : scope;
            const previous =
                threads.get(threadKey(scope, id)) ??
                threads.get(threadKey(shared(scope.workspace), id));
            if (previous && previous.info.audience !== audience) throw audienceFixed();
            const k = threadKey(owner, id);
            const t = threads.get(k) ?? { info: { id, audience, participants: [] }, messages: [] };
            threads.set(k, t);
            if (!t.info.participants.includes(scope.user)) t.info.participants.push(scope.user);
            if (t.info.channel === undefined) {
                t.info.channel = home.channel;
                t.info.place = copy(home.place);
            }
            return copy(t.info);
        },
        async append(scope, id, audience, message, handoff, previousId) {
            const owner = audience === "shared" ? shared(scope.workspace) : scope;
            const previous =
                threads.get(threadKey(scope, id)) ??
                threads.get(threadKey(shared(scope.workspace), id));
            if (previous && previous.info.audience !== audience) throw audienceFixed();
            const entry = toJson(message, "Thread message");
            const k = threadKey(owner, id);
            const t = threads.get(k) ?? {
                info: { id, audience, participants: [] },
                messages: [],
            };
            threads.set(k, t);
            if (!t.info.participants.includes(scope.user)) t.info.participants.push(scope.user);
            const existing = t.messages.find(
                (m) => m.id === entry.id || (m.id === previousId && m.author === scope.user),
            );
            if (!existing) t.messages.push(entry);
            if (handoff?.person) {
                t.info.handedOff = handoff.to;
                delete t.info.holder;
            } else if (handoff) {
                t.info.holder = handoff.to;
                delete t.info.handedOff;
            }
            return copy(existing ?? entry);
        },
        async messages(owner, id, options = {}) {
            const entries = threads.get(threadKey(owner, id))?.messages ?? [];
            const end =
                options.before === undefined
                    ? entries.length
                    : entries.findIndex((m) => m.id === options.before);
            if (end < 0) return [];
            const count = options.limit ?? end;
            if (!Number.isSafeInteger(count) || count < 0)
                throw new AgentkitError("invalid_input", "Invalid limit " + JSON.stringify(count));
            return copy(entries.slice(Math.max(end - count, 0), end));
        },
        async memories(owner) {
            return copy(notes.get(at(owner.workspace, owner.user)) ?? []);
        },
        async remember(owner, memory) {
            const k = at(owner.workspace, owner.user);
            notes.set(k, [...(notes.get(k) ?? []), toJson(memory, "Memory")]);
        },
        async revise(owner, id, change) {
            const k = at(owner.workspace, owner.user);
            const items = notes.get(k) ?? [];
            const row = items.find((n) => n.id === id);
            if (!row) return false;
            if (change === null)
                notes.set(
                    k,
                    items.filter((n) => n !== row),
                );
            else Object.assign(row, toJson(change, "Memory"));
            return true;
        },
        async read<T>(scope: Actor, key: string) {
            return copy(buckets.get(at(scope.workspace, scope.user, key))) as T | undefined;
        },
        async update<T>(
            scope: Actor,
            key: string,
            change: (value: T | undefined) => T | undefined,
        ) {
            const id = at(scope.workspace, scope.user, key);
            const next = change(copy(buckets.get(id)) as T | undefined);
            if (next === undefined) buckets.delete(id);
            else buckets.set(id, toJson(next, `Stored "${key}"`));
            return next;
        },
        async serial(workspace, key, fn, options = {}) {
            const held = new AbortController().signal;
            const id = at(workspace, key);
            const previous = queues.get(id) ?? Promise.resolve();
            const turn = Promise.withResolvers<void>();
            const mine = turn.promise;
            queues.set(id, mine);
            const done = () => {
                turn.resolve();
                if (queues.get(id) === mine) queues.delete(id);
            };
            try {
                await settled(previous, options.signal);
            } catch (error) {
                // Whoever queued after this turn still waits for the ones before it.
                previous.then(done, done);
                throw error;
            }
            try {
                return await fn(held);
            } finally {
                done();
            }
        },
        async beat(instance, now) {
            beats.set(instance, now);
        },
        async alive(since) {
            return Array.from(beats.entries())
                .filter(([, t]) => t > since)
                .map(([id]) => id);
        },
        async erase(scope) {
            const ids = new Set<string>();
            for (const [id, r] of runs)
                if (sameScope(scope, r.scope)) {
                    ids.add(id);
                    runs.delete(id);
                    log.delete(id);
                    outgoing.delete(id);
                }
            for (const [id, row] of settledWaits)
                if (ids.has(row.wait.run)) settledWaits.delete(id);
                else if (
                    row.wait.workspace === scope.workspace &&
                    row.wait.answer?.by === scope.user
                )
                    row.wait.answer = { by: "", at: row.wait.answer.at };
            for (const [id, { notice }] of queued)
                if (sameScope(scope, notice.scope)) queued.delete(id);
            for (const k of buckets.keys()) {
                const [w, u] = JSON.parse(k) as [string, string];
                if (scope.workspace === w && scope.user === u) buckets.delete(k);
            }
            const common = shared(scope.workspace);
            for (const [k, t] of threads) {
                const [w, u] = JSON.parse(k) as [string, string];
                if (w !== scope.workspace) continue;
                if (u === scope.user) threads.delete(k);
                else if (u === SHARED) {
                    t.info.participants = t.info.participants.filter((p) => p !== scope.user);
                    t.messages = t.messages.filter((m) =>
                        m.role === "user" ? m.author !== scope.user : !m.run || !ids.has(m.run),
                    );
                }
            }
            notes.delete(at(scope.workspace, scope.user));
            const k = at(common.workspace, common.user);
            const kept = (notes.get(k) ?? []).filter((n) => n.author !== scope.user);
            notes.set(k, kept);
        },
    };
}
