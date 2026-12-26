# SDK reference

This reference covers the developer preview. Start with the [runnable examples](../examples/README.md) for complete programs. Fragments below show how calls fit into a host application. Blocks labeled as signatures use shorthand. The [release status](status.md) lists current limitations.

## Principles

1. **Things are plain data.** `tool`, `agent`, `workflow` and `plugin` return values with no state. Only the runtime holds state.
2. **Verbs move work; data lives under nouns.** Anything that starts, continues or stops a run is a top-level method on the client. Everything you read or manage sits under `.threads`, `.waits`, `.memory`, `.schedules`, `.runs`, `.grants` or `.models`.
3. **One way to do each thing.** One way to start work (`run`), one way a run pauses (a wait), one way to extend (`plugin`).
4. **Bind identity once.** The host calls `runtime.for({ workspace, user })` per request, or `runtime.workspace(id)` for work with no person. Every operation inherits it.
5. **Stricter wins.** No later rule, plugin or grant can loosen an earlier refusal or ask.
6. **Good defaults, opt in to what stores facts about people.** Conversation history is on; long-term memories are off until asked for.
7. **The same code, durable or not.** `durable` is one field; nothing else changes.

## Install

Follow [the installation guide](getting-started.md) to install the local tarball into an ESM application on Node 24 or later. The root import needs no provider packages. Install the optional peers for the adapters you use.

| Import                     | Holds                                                                                                                                                                                                                       | Peer dependency                                                                            |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `@agentkit/sdk`            | `tool`, `agent`, `workflow`, `plugin`, `createRuntime`, `askUser`, `widget`, `card`, `person`, `allow`/`ask`/`block`/`change`, `parseDuration`, `memoryStore`, `catalog`, `ToolError`, `AgentkitError`, `ModelError`, types | none                                                                                       |
| `@agentkit/sdk/anthropic`  | `anthropic(model, options?)` model provider                                                                                                                                                                                 | `@anthropic-ai/sdk`                                                                        |
| `@agentkit/sdk/openai`     | `openai(model, options?)`, on the Responses API                                                                                                                                                                             | none                                                                                       |
| `@agentkit/sdk/google`     | `google(model, options?)`, on Gemini's `generateContent`                                                                                                                                                                    | none                                                                                       |
| `@agentkit/sdk/xai`        | `xai(model, options?)`, on the Responses API                                                                                                                                                                                | none                                                                                       |
| `@agentkit/sdk/openrouter` | `openrouter(model, options?)`                                                                                                                                                                                               | none                                                                                       |
| `@agentkit/sdk/ollama`     | `ollama(model, options?)`                                                                                                                                                                                                   | none                                                                                       |
| `@agentkit/sdk/compatible` | `openaiCompatible(model, options)`, for any Chat Completions server                                                                                                                                                         | none                                                                                       |
| `@agentkit/sdk/postgres`   | `postgres()` store                                                                                                                                                                                                          | `pg`                                                                                       |
| `@agentkit/sdk/temporal`   | `temporal()`, `createWorker()`                                                                                                                                                                                              | `@temporalio/client`, `@temporalio/worker`, `@temporalio/workflow`, `@temporalio/activity` |
| `@agentkit/sdk/channels`   | `handler`, `channel`, `slack`, `linq`, `web`, `optedOut`, `ChannelError`, `keyword`, `carrierKeywords`, text helpers                                                                                                        | none                                                                                       |
| `@agentkit/sdk/react`      | `useChat`, `Chat`, `ChatView`, `chatReducer`, primitives, `themeVariables`                                                                                                                                                  | `react` (optional peer)                                                                    |
| `@agentkit/sdk/playground` | `playground()`, `demo()`                                                                                                                                                                                                    | none                                                                                       |
| `@agentkit/sdk/testing`    | `scriptedModel`, `toolCall`, `providerContract`, `channelContract`                                                                                                                                                          | none                                                                                       |

Channels, React and the playground stay subpaths of `@agentkit/sdk`, not separate packages.

> **Not built yet:** `@agentkit/sdk/voyage` (embedder), `@agentkit/sdk/connect` (OAuth accounts), `@agentkit/sdk/mcp` (`mcpTools`, `serveMcp`), `@agentkit/sdk/otel`, tool packs such as `@agentkit/tools-google`, a CLI, and `scenario`, fakes, a `Store` contract suite and `evaluate` in `@agentkit/sdk/testing`.

## Hello world

This example calls a paid provider. Install `@anthropic-ai/sdk` and set `ANTHROPIC_API_KEY` on the server. For an offline first run use [minimal.ts](../examples/minimal.ts).

```ts
import { agent, createRuntime } from "@agentkit/sdk";
import { anthropic } from "@agentkit/sdk/anthropic";

const helper = agent({
    name: "helper",
    instructions: "Be brief.",
    model: anthropic("claude-sonnet-5-5"),
});
const runtime = createRuntime({
    agents: [helper],
    scope: { workspace: "demo", user: "me" },
});

const { text } = await runtime.run(helper, "Hi").result;
```

## Scope

Bind the identity once, from your own sign-in. Everything after that acts as that identity and can't be overridden per call.

- **A person:** `runtime.for({ workspace, user })` gives a client for that person in that workspace. Runs, threads, waits, approvals, personal memories, grants, export and erasure live here. A scope with a missing or empty `user` throws `invalid_scope` instead of falling back to the workspace client, so a host whose sign-in returns no user can't widen access by accident.
- **A workspace:** `runtime.workspace(id)` gives a client for work with no person behind it: schedules, workspace and agent memories, shared threads, usage, and listing runs and waits for admin pages. It has no `run` and no personal data. A person's runs show only their id, agent, user, thread, time and status, never text or events, and a person's waits show no tool input or answer. The workspace's own runs (those its schedules start) are its own data, so it reads them in full and answers their waits that name no reviewer label. Give this client only to people who administer the workspace.
- **One identity for the whole process:** pass `scope` to `createRuntime` (a CLI, a script, a single-user app) and call `run` directly.

```ts
const runtime = createRuntime({ agents: [support] });

app.post("/api/chat", async (req, res) => {
    const session = await auth(req);
    const maya = runtime.for({ workspace: session.workspaceId, user: session.userId });
    res.json(await maya.run(support, req.body.text, { thread: req.body.threadId }).result);
});

const acme = runtime.workspace("acme");
const usage = await acme.usage();
```

To create a workspace schedule, configure a durable driver and register the workflow as in [schedules.ts](../examples/schedules.ts).

`thread` selects a conversation and `context` carries application data for one run. Neither changes identity.

```ts
type UserScope = Readonly<{ workspace: string; user: string }>;
type WorkspaceScope = Readonly<{ workspace: string; user?: undefined }>;
type Scope = UserScope | WorkspaceScope; // `if (scope.user)` narrows to a person

interface Runtime {
    close(options?: { wait?: Duration }): Promise<void>;
    for(scope: UserScope): UserClient;
    workspace(id: string): WorkspaceClient;
}

declare function createRuntime(config: RuntimeConfig & { scope: UserScope }): BoundClient;
declare function createRuntime(config: RuntimeConfig & { scope?: never }): Runtime;
```

`UserClient` has the [verbs](#verbs) and all of [data](#data). `WorkspaceClient` has `schedules`, `memory` (workspace and agent memories), `usage`, `approve`/`decline`/`answer` for its own runs' waits, and read-only `runs`, `waits` and `threads` for the whole workspace. In the rest of this document, `runtime` means a `UserClient` unless stated otherwise. Both client types, and every type below, are exported from `@agentkit/sdk`.

- The base runtime from `createRuntime` has no run, event or data methods: bind first. A client has no `for`.
- IDs are checked synchronously when binding, including for JavaScript callers, and copied into a frozen view. All views share the engine, store, providers and workers. There is no mutable current user on the runtime.
- Identity overrides in run options, filters and wait responses are rejected. Workspace and permissions are checked on every operation, including reads by ID and event subscriptions. A resource ID alone grants no access.
- Queued work, waits and schedules keep the scope that started them; children and resumed runs inherit it. A schedule added by a `WorkspaceClient` runs with no user, so its agent can't use personal memories. A reviewer acts through their own client and is recorded separately from the original speaker.

## tool()

API shorthand

```text
tool({
    name: string;                            // 1 to 64 letters, digits, "_" or "-"
    description: string;
    input: Schema<In, I>;                    // a Standard Schema with Standard JSON Schema (zod 4, or jsonSchema.input by hand)
    run(input: I, ctx: ToolContext): Promise<O>;
    effect?: "read" | "write" | "send" | "pay" | "delete";   // default "write"
    connection?: string;                     // the account it needs, e.g. "google"
    output?: Schema<O>;
    toModel?(output: O): unknown;            // a shorter view for the model
    timeout?: Duration;                      // default "60s"
    retry?: boolean;                         // safe to repeat; "read" tools retry anyway
    show?: Widget<NoInfer<O>>;               // draws the output as a widget after each successful call
})

type ToolContext = Scope & { audience?, thread?, context, callId, signal, progress(data), credential? };
// credential: what createRuntime({ credentials }) returned for the tool's `connection`
```

`throw new ToolError(message)` tells the model what went wrong. Tools never pause halfway; see [Waits](#waits).

`Schema<In, Out>` is a Standard Schema: `In` is what a caller passes (`ctx.tool`, `run` for a workflow), `Out` is what validation returns and `run` receives, so transforms and defaults type correctly. `createRuntime` converts each tool's input to JSON Schema once and throws if it can't. When the model sends input that fails validation, the tool result names each issue (`Invalid tool input: id: expected number`) so the model can correct it.

A tool should stop when `ctx.signal` aborts. After a timeout the runtime moves on, but it can't stop code that ignores the signal: the model is told a write may still complete, and the logger hears when the tool settles.

`ctx.progress(data)` records a `progress` event. Each tool call keeps at most 100, at most one per 100 ms, each at most 4 KB of JSON; the rest are dropped.

## agent()

API shorthand

```text
agent<O = string, C = unknown>({
    name: string;                            // 1 to 64 letters, digits, "_" or "-"
    instructions: string | string[] | ((ctx: { context: C }) => string | string[]);
    model: ModelProvider | string | (ModelProvider | string)[];   // a model id "provider:model", a role name, or a list that falls back in order
    description?: string;                    // how a parent agent sees it as a subagent
    effort?: "low" | "medium" | "high" | "xhigh" | "max";
    tools?: Tool[];
    subagents?: Agent[];
    handoffs?: (Agent | Person)[];           // person("support-team")
    guardrails?: "allow" | "ask" | {
        tools?: Record<string, "allow" | "ask" | "block" | { askAbove?: Record<string, number>; approvers?: string }>;
        beforeTool?: (call, scope) => Decision;      // allow() | ask() | block(reason) | change(input)
        afterTool?: (output, scope) => Decision;     // allow() | ask() | block(reason) | change(output)
        beforeReply?: (text, scope) => Decision;     // allow() | ask() | block(reason) | change(text)
    };                                       // default: read tools run, every other tool asks
    memory?: "user" | "workspace" | "agent" | {   // the word turns on recalled memories of that kind
        memories?: false | "user" | "workspace" | "agent" | {
            per: "user" | "workspace" | "agent";
            tools?: boolean;                 // search_memories, list_memories, add_memory, delete_memory
            recall?: { important?: number; relevant?: number };   // default 5 and 8
        };                                   // default false
        history?: false | number | { recent?: number; chars?: number; search?: boolean };
                                             // default { recent: 40, chars: 100000 }; search adds search_thread
    };
    output?: Schema<unknown, O>;             // typed result instead of text
    show?: Widget<NoInfer<O>>;               // draws the output as a widget; needs `output`
    context?: Schema<unknown, C>;            // typed data each run passes in
    limits?: { steps?: number; dollars?: number; time?: Duration; onLimit?: "answer" | "stop" };   // default 20 steps, 10 minutes, answer
    plugins?: Plugin[];
})
```

`Agent<O, C>` carries the output type: `result.output` and `ctx.agent()` are `O`, the `output` schema's value, or the reply text when there is no schema. No cast is needed. `show` never changes `O`: the type comes from `output` (or a tool's `run`), and a widget without a `data` schema fits any output, interfaces included.

- **`output`:** the schema goes to the model as structured output when the model enforces it (`capabilities.output`, from the catalog), and is described in the system prompt otherwise. Fenced JSON is accepted. If the answer doesn't validate, the model gets the issues and one more try; then the run fails with code `invalid_output`.
- **`effort`:** sent with every model call; it overrides the provider's default. A level a model doesn't take is rounded down to the nearest one it does, or up when there is none below, and logged once at startup.
- **`limits.steps`** counts every model call. With `onLimit: "answer"`, the last allowed call is the closing one: tools stay defined but can't be called, and the model is asked to summarize. The run ends with `status: "limit"` and `code: "step_limit"`. A subagent shares its parent's step and dollar budget.
- **`memory`:** `memory: "user"` is short for `{ memories: "user" }`. Recalled memories go into the system prompt as data. Personal memories are never recalled in a shared thread or a run with no user.

> **Not built yet:** memory learning (`learn`), embeddings and an `embedder`, history summaries (`history.summary`), compaction (`compact`), and an agent `connections: "private" | "shared"` field. Today `createRuntime({ credentials })` receives the thread's audience and decides which account to return.

Everything that can stop or change what an agent does lives in `guardrails`, and it uses four words everywhere:

| Word     | Before a tool runs                    | After a tool returns              | Before a reply is sent     |
| -------- | ------------------------------------- | --------------------------------- | -------------------------- |
| `allow`  | it runs                               | the model sees the output         | it's sent                  |
| `ask`    | a person approves first               | a person reviews the output       | a person reviews the reply |
| `block`  | it doesn't run; the model is told why | the model gets the reason instead | it isn't sent              |
| `change` | it runs with different input          | the model sees edited output      | an edited reply is sent    |

- **Not set:** each tool's `effect` decides. Read tools run; every other tool asks.
- **One word:** `guardrails: "allow"` or `"ask"` sets every tool.
- **`tools`:** lists only the tools that differ from their effect's default. `askAbove` allows the call up to the caps and asks above them; `approvers` names a group that `createRuntime({ approvers })` resolves to people.
- **`beforeTool`, `afterTool`, `beforeReply`:** code, for what the data can't say. Each gets the value and the run's scope.
- **A rule with no caps** (`{ approvers: "finance" }`) keeps the tool's level from its effect; it only says who approves.
- **Subagents and handoffs** are tools too (`ask_<name>` for each subagent, and one `handoff` tool whose `to` names the target). They run by default, since the child's own guardrails apply to what it does, and can be set by name in `tools` or checked in `beforeTool` like any tool. Company `policy` covers them by effect: a subagent call is a `read` (its own tools are checked as it calls them), and a handoff to a person is a `send`. A handoff note becomes a message in the thread, so the agent's `beforeReply` checks it: `block` refuses the handoff and tells the model, `change` rewrites the note and `ask` holds the handoff for review.
- **`beforeReply`** also covers what subagents stream: while the agent or any parent agent has one, text and thinking deltas aren't sent as events, and a subagent's `done` event leaves out its reply, which reaches the parent as a tool result.
- **A `change` that returns the value the call already has** settles, so an idempotent hook such as redaction lets the call run. Checks run again only when the input really changed, up to four rounds.
- **Shared memories:** when the model calls `add_memory` for workspace or agent memories, a person approves it even under `guardrails: "allow"`, because those memories reach every person's prompt. Name `add_memory` in `tools` to change that.

Before a call, the tool's level, company `policy`, `beforeTool` and each plugin's `beforeTool` all apply, and the strictest wins: `block` beats `ask`, and `ask` beats `allow`. A `remember` grant can turn `ask` into `allow`, never past `policy` or a `block`. The data part is storable, so a teammate kept in a database row keeps its levels there.

## workflow()

API shorthand

```text
workflow({
    name: string;
    input: Schema<In, I>;
    limits?: { time?: Duration };       // default: no limit
    run(ctx: WorkflowContext, input: I): Promise<O>;
})

type WorkflowContext = Scope & {
    step(name, fn, { retry? }?), agent(agentOrName, task, { limits? }?), tool(tool, input),
    approval(name, { approvers?, show }), ask(text, { choices? }?),
    sleep(duration), until(date), now(), id(), patched(id), continueAsNew(input),
};
```

All I/O goes through `ctx`, one call at a time. Recorded values are JSON, failures are recorded and rethrown on replay, and `now()` is recorded. See [workflows.md](workflows.md).

`ctx.agent(agentOrName, task, { limits })` resolves to the agent's output (typed by its `output` schema, or the reply text; `unknown` when you pass a name) and throws an `AgentkitError` with code `child_failed` when the agent doesn't finish. A name runs a registered agent or one from `loadAgent`. Each call gets the agent's own limits, or `{ limits }` in their place; agents called from a workflow never share a hidden budget. It takes a task string rather than `{ input, thread }`, because agents called from a workflow don't join threads.

The journal records each call under a key built from its name: `step.<name>`, `agent.<agent name>`, `tool.<tool name>`, `approval.<name>`. These keys are stored with the run, so step, agent and tool names are part of the durable contract: renaming one makes an in-flight workflow fail with `replay_mismatch` when it replays.

## plugin()

API shorthand

```text
plugin({
    name: string;
    tools?: Tool[];
    prompt?: { system?: (scope) => string | undefined; turn?: (scope) => string | undefined };
    guardrails?: { beforeTool?; afterTool?; beforeReply? };   // run after the agent's own
    beforeRun?: (run: { id, agent }, scope) => Allow | Block;   // allow() | block(reason)
    on?: { [type in EventType | "*"]?: (event) => void };      // the event narrowed by type
})
```

`prompt.system` and `prompt.turn` both add to the system prompt of each model call; a `turn` that throws is logged and left out. Decision hooks fail closed: a `beforeRun` that throws stops the run. Observers fail open. See [plugins.md](plugins.md).

Plugin guardrails return the same four words as an agent's.

> **Not built yet:** plugin `learn` (with `MemoryOp`) and `setup`.

## createRuntime()

Pass the shared settings below, optionally adding a complete `scope` for a fixed identity. See [Scope](#scope) for both overloads.

```ts
interface RuntimeConfig {
    agents?: Agent[];
    workflows?: Workflow[];
    loadAgent?: (name: string, scope: Scope) => Promise<Agent | undefined>; // agents kept as data
    channels?: Channel[]; // slack(), linq(), web() or your own; replies in their threads go out through them
    approvalLinks?: { url: string; secret: string }; // signed links for pay and delete approvals on channels without buttons
    renderers?: Record<string, Renderers>; // your drawing of widgets, by channel and widget name
    beforeSend?(
        message: Outbound,
        scope: Scope,
        place: Place,
    ): SendDecision | Promise<SendDecision>; // "send", "drop" or { holdUntil }; message.channel and message.kind say what it is
    widgets?: Widget[]; // widgets of agents from loadAgent, so the outbox can draw them after a restart
    deliver?: (item: Delivery) => Promise<void>; // what no registered channel sends
    models?: Record<string, ModelProvider | string>; // roles agents can name: a provider or a model id
    modelKeys?: (
        provider: string,
        scope: Scope,
    ) => string | null | undefined | Promise<string | null | undefined>; // keys per scope; undefined: the environment's; null: no key
    store?: Store; // default: memoryStore()
    durable?: Durable; // default: in-process
    credentials?: (
        provider: string,
        scope: Scope,
        use: { audience: "private" | "shared"; thread?: string },
    ) => Promise<unknown>;
    authorize?: Permission; // who reads and writes shared threads and memories
    canRun?: (scope: Scope, target: string) => boolean | Promise<boolean>;
    maxInput?: number; // characters for run input, threads.add and wait answers; default 100000
    policy?: (scope: Scope) => Policy; // { block?: Effect[]; ask?: Effect[]; waitsExpire?: Duration; grantsExpire?: Duration }
    approvers?: (label: string, scope: Scope) => Promise<string[]>;
    plugins?: Plugin[];
    logger?: Logger; // { warn(data, message), error(data, message) }, as pino and console accept
    tracePrompts?: boolean; // a `prompt` event before each model call
    app?: string; // which app's runs this runtime acts on, when several share a store
    instance?: string; // a stable name for this process, so a restart is recognised at once
}
```

`runtime.close({ wait? })` stops a runtime: it takes no new runs or answers and clears its timers. In-process runs still going get up to `wait` to finish (no time by default); the rest stop with code `interrupted`, and the runtime's heartbeat is cleared so another runtime can recover them at once. A client bound with `createRuntime({ scope })` has `close` too.

Unknown role names and model ids, role names outside `^[a-zA-Z0-9_-]{1,64}$`, model ids missing from the catalog or whose key isn't in the environment (without `modelKeys`), retired models, an agent with tools on a model that can't call them, duplicate agent names and duplicate tool names within an agent throw here, at startup. So do agent and tool names outside `^[a-zA-Z0-9_-]{1,64}$` (including the derived `ask_<name>` subagent tools), tool input or `output` schemas that can't be written as JSON Schema, invalid limits and invalid durations. Each message names the agent, tool or value at fault.

`store` and `durable` take the `Store` and `Durable` interfaces, documented for custom stores and durable drivers in [storage.md](storage.md) and [durable.md](durable.md). They may change in a minor release before 1.0.

`credentials` gets the thread's audience. In a `shared` thread everyone in it reads the tool's output, so return a workspace account or nothing (which opens a connection wait) rather than the speaker's personal account, unless sharing it is intended.

`policy.waitsExpire` defaults to `"1h"` and `policy.grantsExpire` to `"30d"`.

`logger` receives what the SDK handles without throwing: a model call that failed and was retried or replaced, a tool that threw or timed out, a tool that finished after it was stopped, a hook that threw, a failed run, a listener that threw, a delivery that failed. The raw error is under `err`. Without a logger these are dropped; pass `logger: console` during development.

### Durations

```ts
type Duration = `${number}${"ms" | "s" | "m" | "h" | "d"}`; // "250ms", "30s", "10m", "1h", "7d"
declare function parseDuration(value: string): Duration;
```

One whole number and one unit: no `"1h30m"` and no weeks. `Tool.timeout`, `limits.time`, `policy.waitsExpire`, `policy.grantsExpire`, `ctx.sleep` and the schedule options `every` and `catchup` take a `Duration`. `parseDuration` checks a string that comes from data, such as a stored agent's limits, with the same check startup uses, and throws `invalid_config` when it doesn't fit.

### loadAgent

`loadAgent` lets agents come from host data, such as rows people edit. The runtime calls it with a name no registered agent has: for runs started by name, for runs resuming after a wait (looked up again each segment, so edits apply when a run resumes), for schedules by name, for `ctx.agent("name", task)` and for the agent a thread was handed to. A loaded agent's handoff targets must also be returned by `loadAgent` by name.

A `loadAgent` that throws is asked again twice, after 250 ms and 1 second, before the run fails; a durable job leaves that retry to Temporal. Pass a loaded agent by name: `run(object)` with an object that isn't registered throws `unknown_target`, since the run would otherwise use whatever `loadAgent` returns for that name.

Each result goes through the same checks as a registered agent (names, tool names, schemas, limits, effort), once per object, and is cached for 5 seconds per workspace, user and name. A loaded agent with a different name, or one that fails the checks, ends the run as `failed` with `invalid_config`; a name nobody knows ends it as `failed` with `unknown_target`.

An agent object only stands for its name: `run(agentObject)` is the same as `run(agentObject.name)`, and passing a different object under a registered name throws `unknown_target`.

### deliver

Replies in a registered channel's threads go out through that channel (see [channels.md](channels.md)); `deliver` gets everything else, so it stays as an escape hatch. When a top-level run ends (`type: "reply"`, with `result`), waits on a person (`type: "wait"`, with `wait`), or a wait it showed is settled or expires (`type: "settled"`, with `status` and `wait`, so a card can change), the item is written to the store's outbox in the same save as the event, then sent. That covers runs started from channels, `run`, schedules, and runs resumed after an approval or answer. Subagent runs aren't delivered on their own.

```ts
type Delivery =
    | {
          type: "reply";
          id: string;
          run: RunId;
          agent: string;
          result: Result;
          scope: Scope;
          thread?: string;
          audience?: Audience;
      }
    | {
          type: "wait";
          id: string;
          run: RunId;
          agent: string;
          wait: Wait;
          scope: Scope;
          thread?: string;
          audience?: Audience;
      }
    | {
          type: "settled";
          id: string;
          run: RunId;
          agent: string;
          status: "approved" | "declined" | "answered" | "expired" | "cancelled";
          wait: Wait;
          scope: Scope;
          thread?: string;
          audience?: Audience;
      }
    | {
          type: "widget";
          id: string;
          run: RunId;
          agent: string;
          name: string;
          data: Json;
          callId?: string;
          scope: Scope;
          thread?: string;
          audience?: Audience;
      }
    | {
          type: "notice";
          id: string;
          text: string;
          scope: Scope;
          thread?: string;
          audience?: Audience;
      };
```

Items in a channel's thread also carry `channel` and `place`, the thread's home as the channel keeps it, such as `{ team, conversation, thread? }` for Slack or `{ chat }` for Linq. `placeOf(slackChannel, item)` returns the place typed for that channel, or undefined for another channel's item. A reply has `shown: true` when the agent showed its output as a widget just before it.

A send that throws is logged and tried again once it is due: after 30 seconds, then twice as long each time up to an hour, by a sweep every 30 seconds in each runtime that has `deliver` or a channel other than web, on each recovery pass of a durable worker, and when a durable job is retried. After 10 failed sends the item is kept as dead, logged as an error and not tried again. Deliveries are at least once, so dedupe on `id`, which is `<run>:<seq>` and stays the same across retries. Notices come only from channel handlers; they are kept in the store the same way, with the same retries, so a reply such as the one to STOP doesn't depend on the platform sending its event again.

A thread records the channel that started it, and deliveries go to that channel. A handler only enters its own channel's threads, `run` may continue a person's own private channel thread but not start one under a channel's name, and a delivery whose run came from another channel than the thread's is refused and kept as dead. Opted-out people get nothing but notices through a registered channel; a host that sends Linq through `deliver` checks `optedOut(runtime, scope, "linq")` itself. Opt-out is kept per person per channel, and only channels that declare `capabilities.optOut` read STOP and START.

### Which runs a runtime acts on

Omit `app` when using the product's own store. Several groups of runtimes can deliberately share one store and use `app` for routing. Threads, memory, consent and account erasure share a workspace and user identity across those groups. Each run records the `app` of the runtime that started it, and a runtime acts on a run it didn't start (recovery after a restart, expiry timers, delivery retries, durable resubmission) only when the run is its app's and it can resolve that run's agent or workflow for the run's scope: registered, or returned by `loadAgent`. An in-process runtime with a store looks for runs whose runtime stopped when it starts and every 30 seconds after. A run waiting on a person whose runtime stopped writing its heartbeat (for 60 seconds), or closed, or restarted under the same `instance`, is adopted by one live runtime with a versioned save, which then holds its expiry timer. A run cut off mid-segment ends as `failed` with `interrupted`, set by a runtime that can resolve it.

## Verbs

Here `client` is bound to a user.

API shorthand

```text
const run = client.run(agentOrWorkflowOrName, input, { thread?, context?, audience? }?);
for await (const event of run) { … }
const result = await run.result;    // never rejects
await run.stop(reason?);

await client.approve(waitId);          // optional second argument { edits?, remember? }
await client.decline(waitId);          // optional second argument { reason? }
await client.answer(waitId, value);    // a question
await client.answer(waitId);           // after the connection is saved

const off = client.on(type | "*", fn);   // events of this person's runs in this process
```

- With `thread`, the run joins that thread's queue: one run at a time per thread.
- `on("text", (e) => e.delta)` narrows the event by type, and so does `Plugin.on`.
- `run.id` is a `RunId` and `wait.id` a `WaitId`: branded strings, so one can't be passed where the other belongs. Every input that takes an id still accepts a plain string.
- An unregistered name throws `unknown_target` synchronously from `run`, unless `loadAgent` is set: then the run starts and ends as `failed` with `unknown_target` if nothing loads. Invalid workflow input or input over `maxInput` throws synchronously too. Missing identity fails earlier, when binding scope.

`result` is a union by `status`:

```ts
type Result<O> = { text: string; usage: Usage; cost: number; waits: Wait[] } & (
    | { status: "done"; output?: O } // absent after a handoff
    | { status: "waiting" }
    | { status: "limit" | "failed"; code: ErrorCode; error: string }
    | { status: "stopped"; code?: ErrorCode; error?: string }
);
```

- `text` is the final answer, not the narration between tool calls. A cut-off or refused reply keeps its partial text.
- `code` says why a run ended (see [Errors](#errors)), and `error` is a message safe to show the run's user. Errors from code the SDK doesn't own appear only by class name; the logger gets the full error.
- `waits` holds the open waits when `status` is `"waiting"`. Once `run.result` resolves to `waiting`, follow the same run through `client.runs.follow(id, { after })` or read `client.runs.get(id)`.

`approve`, `decline` and `answer` resolve to an `Answer`:

```ts
type Answer =
    | {
          status: "approved" | "declined" | "answered" | "expired" | "cancelled";
          run: RunId;
          result?: Result;
      }
    | {
          status: "already";
          run: RunId;
          settled: "approved" | "declined" | "answered" | "expired" | "cancelled";
          by?: string;
      };
```

- `result` is the resumed run's result, given only to the person whose run it is.
- `"already"` means someone settled the wait first; `by` names them when a person did. It goes to the asker or an eligible approver. Anyone else gets `wait_unavailable`.
- `remember: true` stores a grant, so the same person's later calls to that tool with exactly the same input, in the same thread and agent, run without asking. It never covers an effect in `policy.ask`.
- `decline` works on every kind of wait. On a question or connection wait, the reason goes to the model as an error result, so a person who won't link an account doesn't have to wait for expiry.
- For waits, the caller's scope supplies the answering user. A tool's `approvers` label still selects eligible reviewers.

## Data

API shorthand

```text
client.threads.list()  .get(id)  .messages(id, { before?, limit? })  .add(id, { text, audience?, id? })
client.waits.list({ thread?, kind?, status? }?)  .get(id)
client.memory.list({ per?, owner? }?)  .search({ query })  .add({ text, per?, owner?, importance? })  .update(id, { text })  .delete(id)
client.schedules.add(agentOrWorkflowOrName, { every | cron | at, input, overlap?, timezone?, catchup? })  .list()  .pause(id)  .resume(id)  .delete(id)  .runNow(id)
client.runs.get(id)  .list({ thread?, agent?, status?, before?, limit? }?)  .events(id, { after?, limit? })  .follow(id, { after?, signal? })  .recover(id)  .reconcile(id, { output } | { error } | { retry: true })
client.grants.list()  .delete(id)
client.usage({ agent?, from?: Date, to?: Date }?)
client.models.list({ provider?, capability?, status? }?)
client.export()   client.erase()
```

All filters narrow the current scope. Export and erasure apply to the bound user in the bound workspace. `runs.recover` is on the person's client only.

- `runs.list` returns run summaries newest first, 50 a page unless `limit` says otherwise (at most 500). Pass the last run's id as `before` for the next page. `runs.events` returns up to 1000 stored events after `after`. `runs.follow` yields stored events after `after` as they are saved and ends once the run is done or waits on a person with nothing stored after the wait; pass a `signal` to stop it sooner.
- `waits.list` returns open waits, newest first. With `status` (`"approved"`, `"declined"`, `"answered"`, `"expired"` or `"cancelled"`) it lists the newest 500 waits settled that way instead. `waits.list` and `waits.get` leave out waits past their expiry, even before the expiry timer settles them.
- `threads.list` returns `{ id }` for each thread the person can see.
- `export()` reads runs a page at a time and returns their summaries, never state or events. `erase()` also takes the person's words out of copies in other people's runs (see [memory.md](memory.md#retention)).
- Schedules need a durable driver: without one, `schedules.add` throws `unavailable`.
- `models.list` returns the catalog's models, each with `available` (a key resolves for this scope) and `roles` (the roles that name it). See [models.md](models.md#models-a-scope-can-use).

`threads.add` records a message without starting a run: unaddressed lines in a shared thread, and backfill. A thread's `audience` is set on first `add` or `run` and defaults to `"private"`.

## Events

Every event has `type`, `run`, `seq`, `at`, `agent`, and `parent` (the parent run's id) when it comes from a subagent. Events are stored in run logs, so these payloads are part of the persisted format and are final for 0.1.0.

| `type`             | Fields                                                                                                                                                                        |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start`            | `model`                                                                                                                                                                       |
| `text`, `thinking` | `delta`. Stored merged: one event per row of deltas, and each live delta carries that event's `seq`                                                                           |
| `call`             | `callId`, `name`, `input`                                                                                                                                                     |
| `progress`         | `callId`, `data`                                                                                                                                                              |
| `result`           | `callId`, `output`, `error` (boolean), `ms` (0 when the tool didn't run)                                                                                                      |
| `check`            | `stage` (`beforeTool`, `afterTool` or `beforeReply`), `name`, `decision` (`allow`, `ask` or `block`), `reason?`                                                               |
| `wait`             | `wait`: when it opens, and again when it is settled                                                                                                                           |
| `widget`           | `name`, `data`, `callId?`: something a tool or the agent showed, by a widget's name                                                                                           |
| `handoff`          | `to`, `note`                                                                                                                                                                  |
| `step`             | `model`, `stop`, `usage`, `cost`, `ms`                                                                                                                                        |
| `error`            | `code`, `message`, `willRetry?: true`. With `willRetry`, drop the text and thinking streamed since the last `step`: the model call starts again on the same or the next model |
| `memory`           | `action` (`add` or `delete`), `id`                                                                                                                                            |
| `prompt`           | `system`, `messages`, `tools` (tool names). Only with `tracePrompts`                                                                                                          |
| `done`             | `result`                                                                                                                                                                      |

## Errors

Everything the SDK throws or reports is an `AgentkitError` with a stable `code`, so hosts can map errors without matching message text. Messages name the agent, tool, field or value at fault. Validation errors carry `issues` (`{ message, path? }`). `ModelError` adds `model`, `status`, `retryable` and `retryAfter` (milliseconds), and its code is `model_error`, `context_window` or `model_refused`.

| Code                                            | Meaning                                                                                                         |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `invalid_config`                                | A definition or setting is wrong, at startup or when first used, including a loaded agent that fails the checks |
| `invalid_scope`                                 | `for()`, `workspace()` or `scope` lacks a workspace or user                                                     |
| `invalid_input`                                 | An argument, option, workflow input or edit failed validation                                                   |
| `unknown_target`                                | No registered or loaded agent or workflow by that name, or a different object under a registered name           |
| `wait_unavailable`                              | The wait is missing, or not the caller's to answer                                                              |
| `conflict`                                      | The run changed underneath, or the action needs something else first                                            |
| `unavailable`                                   | A durable run, schedule, memory or thread that can't be reached                                                 |
| `replay_mismatch`                               | A workflow or child asked for something different on replay                                                     |
| `child_failed`, `tool_failed`, `step_failed`    | `ctx.agent`, `ctx.tool` or `ctx.step` didn't finish                                                             |
| `model_error`, `model_refused`                  | The model call failed, or the model declined                                                                    |
| `max_tokens`, `context_window`                  | The reply hit the output cap, or the conversation filled the context                                            |
| `invalid_output`                                | The answer didn't match `output` after one retry                                                                |
| `step_limit`, `cost_limit`, `time_limit`        | A limit ended the run                                                                                           |
| `unknown_outcome`, `persist_failed`, `internal` | Durable reconcile needed (`runs.reconcile`), a store write failed, or anything else                             |
| `interrupted`                                   | An in-process run was cut off when its process stopped                                                          |
| `invalid_record`                                | A store returned a malformed record, or was given a value that isn't strict JSON                                |

`ToolError` stays a plain `Error`: its message goes to the model.

## Model providers

A model is a model id (`"openai:gpt-6.1-terra"`), a role name, or a provider instance from a factory. A provider turns one `ModelRequest` into streamed chunks. Custom providers implement this; see [models.md](models.md).

```ts
interface ModelProvider {
    id: string; // "provider:model"
    stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelChunk>;
    capabilities?: Partial<Capabilities>; // unset: tools, no enforced output, every effort level
}
interface ModelRequest {
    system: string;
    messages: Message[]; // Anthropic block shapes; `origin` and `signature` carry other providers' data
    tools: ToolDefinition[]; // { name, description, input_schema }
    toolChoice: "auto" | "none";
    output?: Record<string, unknown>; // JSON Schema, only to providers with capabilities.output
    effort?: "low" | "medium" | "high" | "xhigh" | "max";
    cache: boolean; // the next call resends this request as its prefix
    cacheKey?: string; // a hash of the thread, for providers that route by cache key
}
type ModelChunk =
    | { type: "text" | "thinking"; delta: string }
    | {
          type: "done";
          stop: Stop;
          content: Block[];
          usage: Usage; // { input, output, cacheRead?, cacheWrite?, reasoning? }
          cost: number; // dollars
          refusal?: { category?: string; explanation?: string };
      };
type Stop = "end_turn" | "tool_use" | "max_tokens" | "context_window" | "refusal" | "pause_turn";
```

Throw a `ModelError` with `retryable: true` for overload and connection errors so the runtime retries the same model before moving to the next. Use `code: "context_window"` or `"model_refused"` when the provider reports a full context or a refusal as an error; the runtime moves to the next model.

`catalog.models` and `catalog.get(id)` give each bundled model's capabilities, prices, status and when it was checked.

## Waits

A run pauses only between calls, on an `approval` (the pipeline said ask), a `question` (the model called the `ask_user` tool) or a `connection` (a tool's `connection` has no credential yet). Answer with the three verbs above. Who may answer, expiry and binding to the input are in [approvals.md](approvals.md).

The question tool is exported as `askUser`, with tool name `ask_user`. It isn't added automatically: put `askUser` in an agent's `tools`. It takes `{ question, options? }`; up to 10 short options are shown as choices, and any typed answer still works.

`Wait` is a union by `kind`. Every member has `id`, `run`, `workspace`, `askedBy`, `callId`, `tool`, `effect`, `input`, `expires`, `status` and `answer?: { by, at, value? }`. Only `approval` waits may also have `approvers` (a reviewer label), `review: "output" | "reply"` and `remember`.

## Channels and playground

```ts
import { handler, slack, linq, web, channel, optedOut } from "@agentkit/sdk/channels";

const runtime = createRuntime({ agents, channels: [slack({ token, secret }), linq({ token, secret, batch? }), web()], approvalLinks? });
handler(runtime, "slack", { agent, identify: ({ channel, team, sender, place, request }) => Promise<Actor | null>, replies?, receipt? });
handler(runtime, "web", { agent, identify: (request) => Promise<Actor | null>, trace?, threads?: "own" });
```

`handler` returns a `(request: Request) => Promise<Response>` for one registered channel; `"web"` works without registering one. `agent` takes an agent or a name, or for webhook channels a function that picks one per message. `channel(definition)` checks your own channel, including whether it has opt-out (`capabilities.optOut`, with optional `keywords`), and `channelContract` in `@agentkit/sdk/testing` gives the cases it should pass. Run input for an agent is text or `{ text, files }`. Widgets are defined with `widget({ name, data?, text, layout? })` and `card(...)` from `@agentkit/sdk`, and shown with `show` on a tool or agent. See [channels.md](channels.md) and [playground.md](playground.md).

> **Not built yet:** Teams, WhatsApp and email channels, a durable batching window, and Linq reactions as answers.

## Not built yet

These appear in the design but have no code in 0.1.0:

- Connections and OAuth (`@agentkit/sdk/connect`, agent `connections`). Tool `connection`, `credentials` and connection waits are built.
- Tool packs, MCP (`mcpTools`, `serveMcp`) and OpenTelemetry (`otel()`).
- Memory learning, embeddings and `embedder`, history summaries and compaction.
- Plugin `learn` and `setup`, and `ToolContext.log`.
- A CLI, including `agentkit worker`; call `createWorker` in your own process.
- `scenario`, fakes, a `Store` contract suite and `evaluate` in `@agentkit/sdk/testing`.
- The DeepSeek, Mistral, Groq, Together, Fireworks, vLLM and LM Studio presets, embedders, Bedrock Converse and Gemini on Vertex.
- Parallel tool calls and parallel workflow steps.
- Schedules without a durable driver.
- Token-by-token streaming from a durable worker in another process.
- Teams, WhatsApp and email channels, and widgets written by the model.
