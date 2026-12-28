import type { Duration, Scope, Usage, UserScope } from "./core/engine.ts";
import type {
    Audience,
    EventType,
    Memory,
    MemoryScope,
    Result,
    RunEvent,
    RunId,
    RunStatus,
    ThreadMessage,
    Wait,
    WaitStatus,
} from "./storage/store.ts";
import type { Agent, Run, RunOptions } from "./runtime.ts";
import type { Workflow } from "./workflows/workflow.ts";
import type { Schedule, ScheduleOptions } from "./workflows/schedules.ts";
import type { Grant } from "./storage/data.ts";
import type { FileRef, Json, Keyword, Place } from "./channels/channel.ts";
import type { Jsonify } from "./core/json.ts";
import type { CatalogModel } from "./models/catalog.ts";

export type Target = Agent<unknown> | Workflow | string;
export type InputOf<T> =
    T extends Workflow<unknown, unknown, infer In>
        ? In
        : T extends Agent<unknown>
          ? AgentInput
          : unknown;
export type AgentInput = string | { text: string; files?: FileRef[] };
// A workflow's output is stored as JSON, so its type is the JSON form of what `run` returns.
export type OutputOf<T> =
    T extends Workflow<unknown, infer O, unknown>
        ? Jsonify<O>
        : T extends Agent<infer O>
          ? O
          : unknown;
export type EventOf<K extends EventType | "*"> = K extends EventType
    ? Extract<RunEvent, { type: K }>
    : RunEvent;

export interface RunSummary {
    id: RunId;
    agent: string;
    thread?: string;
    created: string;
    status: RunStatus;
    result?: Result;
}
export interface RunOverview extends RunSummary {
    user: string;
}
export type RunFilter = {
    thread?: string;
    agent?: string;
    status?: RunStatus;
    // The id of the last run on the previous page.
    before?: string;
    // Default 50, at most 500.
    limit?: number;
};
export type Resolution = { output: unknown } | { error: string } | { retry: true };
export interface Runs<R> {
    get(id: string): Promise<R | undefined>;
    // Newest first.
    list(filter?: RunFilter): Promise<R[]>;
    // Up to 1000 stored events after `after`.
    events(id: string, options?: { after?: number; limit?: number }): Promise<RunEvent[]>;
    // Stored events after `after` as they are saved. Ends once the run is done, or waits on a
    // person with nothing stored after the wait, or when `signal` aborts.
    follow(
        id: string,
        options?: { after?: number; signal?: AbortSignal },
    ): AsyncGenerator<RunEvent>;
    reconcile(id: string, resolution: Resolution): Promise<Result>;
}
// Open waits by default. Another status lists the newest 500 waits settled that way, for
// history such as past approvals.
export type WaitFilter = {
    before?: string | undefined;
    limit?: number | undefined;
    thread?: string | undefined;
    kind?: Wait["kind"] | undefined;
    status?: WaitStatus | undefined;
};
export type Answer =
    | {
          status: Exclude<WaitStatus, "open">;
          run: RunId;
          // The resumed run's result, for the person whose run it is.
          result?: Result;
      }
    | {
          status: "already";
          run: RunId;
          settled: Exclude<WaitStatus, "open">;
          // Who settled it, when a person did.
          by?: string;
          result?: undefined;
      };
export interface Thread {
    id: string;
    audience: Audience;
    participants: string[];
    holder?: string;
    handedOff?: string;
    // The channel that started the thread, when one did.
    channel?: string;
}
export interface Threads {
    list(): Promise<{ id: string }[]>;
    get(id: string): Promise<Thread | undefined>;
    // Oldest first, ending before `before` when given.
    messages(id: string, options?: { before?: string; limit?: number }): Promise<ThreadMessage[]>;
}
export interface Memories<P extends MemoryScope = MemoryScope> {
    list(filter?: { per?: P; owner?: string }): Promise<Memory[]>;
    search(query: { query: string }): Promise<Memory[]>;
    add(memory: { text: string; per?: P; owner?: string; importance?: number }): Promise<Memory>;
    update(id: string, change: { text: string }): Promise<void>;
    delete(id: string): Promise<void>;
}
export interface Schedules {
    list(): Promise<Schedule[]>;
    add(target: Target, options: ScheduleOptions): Promise<Schedule>;
    pause(id: string): Promise<void>;
    resume(id: string): Promise<void>;
    delete(id: string): Promise<void>;
    runNow(id: string): Promise<void>;
}
export type UsageFilter = { agent?: string; from?: Date; to?: Date };
export type ModelChoice = CatalogModel & { available: boolean; roles: string[] };
export type ModelFilter = {
    provider?: string;
    capability?: "tools" | "output" | "image" | "pdf" | "audio";
    status?: CatalogModel["status"];
};
export interface Models {
    // Catalog models, cheapest input first within each provider.
    list(filter?: ModelFilter): Promise<ModelChoice[]>;
}
export type Spend = Usage & { cost: number };
export interface Export {
    scope: UserScope;
    runs: RunSummary[];
    schedules: Schedule[];
    memory: Memory[];
    grants: Grant[];
    threads: { id: string; messages: ThreadMessage[] }[];
}
export interface UserClient {
    run<T extends Target>(target: T, input: InputOf<T>, options?: RunOptions): Run<OutputOf<T>>;
    // Events of this person's runs in this process, until the returned function is called.
    on<K extends EventType | "*">(type: K, fn: (event: EventOf<K>) => void): () => void;
    approve(id: string, options?: { edits?: unknown; remember?: boolean }): Promise<Answer>;
    decline(id: string, options?: { reason?: string }): Promise<Answer>;
    // A question's answer, or nothing once a connection is saved.
    answer(id: string, value?: unknown): Promise<Answer>;
    waits: {
        list(filter?: WaitFilter): Promise<Wait[]>;
        get(id: string): Promise<Wait | undefined>;
    };
    runs: Runs<RunSummary> & { recover(id: string): Promise<Result> };
    schedules: Schedules;
    threads: Threads & {
        resume(id: string): Promise<boolean>;
        add(
            id: string,
            message: { text: string; audience?: Audience; id?: string },
        ): Promise<ThreadMessage>;
    };
    memory: Memories;
    grants: { list(): Promise<Grant[]>; delete(id: string): Promise<void> };
    export(): Promise<Export>;
    erase(): Promise<void>;
    usage(filter?: UsageFilter): Promise<Spend>;
    models: Models;
}
// Another person's wait, as the workspace client sees it: no tool input and no answer.
export type WaitSummary = Wait | Omit<Wait, "input" | "answer">;
export interface WorkspaceClient {
    schedules: Schedules;
    memory: Memories<"workspace" | "agent">;
    threads: Threads;
    runs: Runs<RunOverview>;
    waits: {
        list(filter?: WaitFilter): Promise<WaitSummary[]>;
        get(id: string): Promise<WaitSummary | undefined>;
    };
    // Answers the waits of the workspace's own runs that name no reviewer label.
    approve(id: string): Promise<Answer>;
    decline(id: string, options?: { reason?: string }): Promise<Answer>;
    answer(id: string, value?: unknown): Promise<Answer>;
    usage(filter?: UsageFilter): Promise<Spend>;
    models: Models;
}
export type CloseOptions = {
    // How long in-process runs may keep going before they are stopped. Default "0ms".
    wait?: Duration | undefined;
};
export interface Closable {
    // Stops taking new runs and answers, stops this runtime's timers and sweeps, and ends its
    // in-process runs as failed with code "interrupted" once `wait` is over. Another runtime then
    // takes over their waits. Durable runs carry on in their workers. The store stays open.
    close(options?: CloseOptions): Promise<void>;
}
export type BoundClient = UserClient & Closable;
export interface Runtime extends Closable {
    // Always a person: a scope with a missing or empty user throws rather than widening access.
    for(scope: UserScope): UserClient;
    // Work with no person behind it, such as schedules and admin pages.
    workspace(id: string): WorkspaceClient;
}
type Placed = {
    scope: Scope;
    thread?: string;
    audience?: Audience;
    channel?: string;
    place?: Place;
};
// Use the stable id as the idempotency key across retries.
export type Delivery =
    // `shown` is set when the agent showed its output as a widget, delivered just before.
    | (Placed & {
          type: "reply";
          id: string;
          run: RunId;
          agent: string;
          result: Result;
          shown?: true;
      })
    | (Placed & { type: "wait"; id: string; run: RunId; agent: string; wait: Wait })
    // A wait that was answered, expired or cancelled, so a card asking for it can change.
    | (Placed & {
          type: "settled";
          id: string;
          run: RunId;
          agent: string;
          status: Exclude<WaitStatus, "open">;
          wait: Wait;
      })
    // Something a tool or the agent showed, as its widget's name and data.
    | (Placed & {
          type: "widget";
          id: string;
          run: RunId;
          agent: string;
          name: string;
          data: Json;
          callId?: string;
      })
    // `keyword` is set on the answer to STOP, START or HELP.
    | (Placed & { type: "notice"; id: string; text: string; keyword?: Keyword });
export type { Duration };
