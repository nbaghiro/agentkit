# @agentkit/sdk

This developer preview runs scoped agents and workflows in Node. The default store keeps data in memory. Use the PostgreSQL adapter to resume pending approvals across runtime instances. The package is private and has no npm release.

The package is ESM only and needs Node 24 or later. A CommonJS project on Node 24 or later can still load it with `require()`, through Node's support for requiring ES modules. The subpaths are `/anthropic`, `/openai`, `/google`, `/xai`, `/openrouter`, `/ollama`, `/compatible`, `/postgres`, `/temporal`, `/testing`, `/channels`, `/react` and `/playground`. TypeScript users of `/react` also need `@types/react`, since React 19 ships no types of its own.

## Install the preview

From a checkout with Node 26 and pnpm 10.33.2, run `pnpm install --frozen-lockfile` and `pnpm pack:sdk`. In your ESM project on Node 24 or later, install the resulting tarball with `npm install /path/to/agentkit/sdk/dist/release/agentkit-sdk-0.1.0-rc.1.tgz`. Use `@agentkit/sdk` for imports. The package has no required model dependency.

## Try a run

Run this example in an ESM project with the local tarball installed. It uses the scripted model and needs no account or keys.

```ts
import { agent, createRuntime } from "@agentkit/sdk";
import { scriptedModel } from "@agentkit/sdk/testing";

const concierge = agent({
    name: "concierge",
    instructions: "Answer questions about the hotel.",
    model: scriptedModel(["Checkout is at noon."]),
});

const runtime = createRuntime({ agents: [concierge] });
const guest = runtime.for({ workspace: "hotel", user: "maya" });
const result = await guest.run(concierge, "When is checkout?").result;
await runtime.close();
if (result.status !== "done") throw new Error(result.status);
process.stdout.write(result.text + "\n");
```

A host must authenticate the user and check workspace membership before binding a scope. `runtime.for({ workspace, user })` returns a client for that person, with runs, approvals, threads, waits, memories, grants, export and erasure. `runtime.workspace(id)` returns a workspace client for work with no person behind it: schedules, workspace and agent memories, usage, shared threads, and runs and waits across the workspace. A person's runs and waits show only metadata there, never text, events, tool input or answers. It reads the workspace's own scheduled runs in full and answers their waits that name no reviewer label. It can't start runs. `runtime.for` needs a user and throws without one, so a missing user never widens access to the workspace client. For a single identity, pass `scope` to `createRuntime({ agents, scope })` and call `.run()` directly; that scope needs a user. Run options accept `thread`, `audience` and `context`. The runtime rejects identity overrides.

Hooks and tools receive a `Scope`, which is either a `UserScope` (`{ workspace, user }`) or a `WorkspaceScope` with no user. `if (scope.user)` narrows it to a person. Run and wait ids are typed as `RunId` and `WaitId` on what the SDK returns, and every method that takes an id also accepts a plain string, such as one from a URL.

`result.status` tells you how the run ended, and TypeScript narrows the rest from it. `done` carries `output`. `limit` and `failed` always carry a `code` and an `error`. `stopped` may carry them. `waiting` lists the open waits in `waits`. Every result has `text`, `usage`, `cost` and `waits`.

## Typed output

The remaining snippets illustrate parts of an application. They assume a configured client, model roles and host services.

Give an agent an `output` schema and `result.output` has its type, so no cast is needed. The schema goes to the model as structured output when the provider supports it, and into the system prompt otherwise. If the answer doesn't match, the model sees the issues and gets one more try; then the run fails with `code: "invalid_output"`. The runtime holds structured reply text until validation succeeds, so the `text` event follows `step` for these replies. Without a schema, `output` is the reply text.

```ts
import { agent } from "@agentkit/sdk";
import { z } from "zod";

const planner = agent({
    name: "planner",
    instructions: "Plan the work.",
    model: "smart",
    output: z.object({ steps: z.array(z.string()) }),
});
const { output } = await client.run(planner, "Ship the release").result;
output?.steps; // string[] | undefined
```

A model is a model id such as `"openai:gpt-6.1-terra"`, a role name such as `"smart"` from `createRuntime({ models: { smart: "anthropic:claude-opus-5-6" } })`, or a provider from a factory such as `anthropic("claude-haiku-5-5", { effort: "low" })`. A list, such as `["smart", "google:gemini-4-neon"]`, falls back in order. Model ids read their key from the environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY`, `OPENROUTER_API_KEY`), or per workspace from `createRuntime({ modelKeys: (provider, scope) => key })`, where `null` means that workspace has no key and `undefined` falls back to the environment. A model id must be in the bundled catalog (`import { catalog } from "@agentkit/sdk"`), except on OpenRouter and Ollama, and a missing key, an unknown id or a retired model fails at startup.

## Agents from data

Agents can also live in your own data, such as rows people edit. Set `loadAgent(name, scope)` and the runtime calls it for any name that no registered agent has: runs started by name, runs resuming after a wait, schedules, `ctx.agent("name", task)` in workflows, and the agent a thread was handed to. A resumed run looks its agent up again, so an edit applies from the next segment. Handoff targets of a loaded agent must also be returned by `loadAgent` under their own names.

```ts
import { agent, createRuntime, parseDuration } from "@agentkit/sdk";
const runtime = createRuntime({
    agents: [helper],
    async loadAgent(name, scope) {
        const row = await agentRows.find(scope.workspace, name);
        if (!row) return undefined;
        return agent({
            name: row.name,
            instructions: row.instructions,
            model: row.model, // a model id such as "anthropic:claude-sonnet-5-6"
            limits: { time: parseDuration(row.timeLimit) },
        });
    },
});
```

Here `agentRows` is your own data access. Each loaded agent goes through the same checks as a registered one (names, tool names, schemas, limits and effort), once per object, and the result is cached for 5 seconds per workspace, user and name. A loaded agent with a different name, or one that fails the checks, ends the run as `failed` with `invalid_config`; a name `loadAgent` doesn't know ends it with `unknown_target`. An agent object only stands for its name: `run(agentObject)` is the same as `run(agentObject.name)`, and passing a different object under a registered name throws `unknown_target`.

Durations are typed as `Duration`: one whole number and a unit, `ms`, `s`, `m`, `h` or `d`, such as `"30s"` or `"7d"`. Combined values such as `"1h30m"` and weeks aren't accepted. `parseDuration(value)` checks a string that comes from data and returns it typed, or throws `invalid_config`, which is the same check startup applies.

## Tools and approvals

Define a tool with a Standard Schema input and an async `run`. The schema also needs Standard JSON Schema support, which zod 4 has; a hand-written schema can add `jsonSchema.input()`. `createRuntime` converts each schema once and throws if it can't. Agent and tool names must match `^[a-zA-Z0-9_-]{1,64}$`, including the `ask_<name>` tool each subagent becomes. When the model sends invalid input, it gets the issues back so it can correct the call. A tool should stop when `ctx.signal` aborts; after a timeout (default `"60s"`) the run moves on, and code that ignores the signal keeps running. The default effect is a write. Read tools run without approval by default. Include a provider idempotency key such as `ctx.callId` on external writes. A tool that sets `connection: "crm"` reads its saved account from `ctx.credential`, which `createRuntime({ credentials(provider, scope, { audience, thread }) })` resolves. In a `shared` thread everyone there reads the output, so return a workspace account or nothing rather than the speaker's own. When it resolves to nothing, the run opens a connection wait before the tool runs; once the host has saved the account, `client.answer(waitId)` resumes it. Treat all data passed into the SDK as JSON. Events and checkpoints store what the model sees: use `toModel` to keep fields such as tokens out of them. Tool results over 32,768 characters are cut for the model with a note. Run input, `threads.add` messages and wait answers are capped by `createRuntime({ maxInput })` (default 100,000 characters), and thread history by the agent's `memory.history.chars` (default 100,000).

`ctx.progress(data)` stores a `progress` event. Each tool call keeps at most 100 of them, at most one per 100 ms, each at most 4 KB of JSON; the rest are dropped. Progress is also dropped while an `afterTool` hook checks the tool, since it would skip that check.

```ts
import { tool } from "@agentkit/sdk";
import { z } from "zod";

const post = tool({
    name: "post_update",
    description: "Post the reviewed order update",
    input: z.object({ body: z.string() }),
    effect: "send",
    async run({ body }, ctx) {
        return orders.post(ctx.workspace, ctx.user, body, { idempotencyKey: ctx.callId });
    },
});
```

Here `orders` is an application service. Register `tools: [post]` on the agent. Iterate the run for live events, or await `run.result`. A waiting result ends that subscription. `client.on("text", (e) => e.delta)` and a plugin's `on` receive events typed by their `type`. Display the stored tool input to the reviewer and bind their own authenticated client before calling `reviewer.approve(wait.id)` or `reviewer.decline(wait.id, { reason })`. The original client can read `client.runs.get(run.id)`, `client.runs.events(run.id, { after })` for stored events after a sequence number, or `client.runs.follow(run.id, { after })` to keep receiving them until the run is done or waits on a person. Storage keeps one text event per model call: live text deltas carry the `seq` of the event they merge into, so resume from the last event that isn't a delta and drop the text received after it. `client.runs.list()` returns 50 runs a page, newest first; pass `{ before: lastId, limit }` for more.

`approve`, `decline` and `answer` return an `Answer`. When someone already settled the wait, the person who asked or an eligible approver gets `{ status: "already", run, settled, by }` instead of an error, so a second click can be shown as "already answered". Anyone else gets `wait_unavailable`. Settled waits stay in the store for this.

A wait is one of three kinds. An `approval` may name `approvers`, may carry `review: "output"` or `"reply"`, and records `remember` when the asker chose to keep a grant. A `question` comes from `askUser`. A `connection` asks for an account. To let an agent ask the user a question, add `askUser` to its `tools`; the model calls it as `ask_user`, the run waits, and `client.answer(waitId, value)` continues it. It isn't added automatically.

With no `guardrails`, each tool's `effect` decides: read tools run and every other tool asks. `guardrails: "allow"` or `"ask"` sets every tool, and `"ask"` includes reads. List only the tools that differ in `guardrails.tools`, as `"allow"`, `"ask"` or `"block"`, or as a rule such as `{ askAbove: { amount: 50 }, approvers: "finance" }`. A rule allows the call up to each cap and asks above it. A rule without `askAbove` keeps the effect's level. A blocked call never runs, and the model is told why. Subagent tools (`ask_<name>`) and the `handoff` tool run by default, because the child's own guardrails apply. Name them in `guardrails.tools` or check them in `beforeTool` to ask or block. Company `policy` covers them by effect: a subagent call is a `read` and a handoff to a person is a `send`. A handoff note goes through `beforeReply` like a reply.

The hooks `beforeTool`, `afterTool` and `beforeReply` return `allow()`, `ask()`, `block(reason)` or `change(value)`. Plugins add the same hooks with `plugin({ guardrails })`. The strictest answer wins across the tool's level, company `policy`, the agent's hooks and plugin hooks. An `ask` from `afterTool` lets a person review the output before the model sees it, and an `ask` from `beforeReply` holds the reply until a person approves it. These review waits carry `review: "output"` or `"reply"` and can't be edited. A blocked output gives the model the reason instead, and a blocked or declined reply isn't sent. A `change` that returns the value the call already has counts as `allow`, so idempotent redaction hooks work. Hooks fail closed: one that throws makes the call, output or reply wait for a person, a throwing `beforeRun` or `canRun` stops the run, and the logger gets the error. While an agent or its parent has `beforeReply`, text and thinking deltas aren't sent as events. When the model writes a workspace or agent memory, a person approves it even under `guardrails: "allow"`.

The default reviewer is the requesting user. Name a group with `approvers` and configure `createRuntime({ approvers(label, scope) })` to require a separate reviewer. Workflows name the group the same way, with `ctx.approval(name, { approvers, show })`.

Company `policy(scope)` returns `{ block, ask, waitsExpire, grantsExpire }`. `block` and `ask` list effects such as `"pay"` or `"delete"`. Waits expire after one hour and grants after 30 days unless the policy sets a duration. A grant covers exactly the approved input, so a call with any other input asks again. Invalid edits leave the original wait open. Valid edits are checked again. Ask actions can produce another approval.

## Delivering replies

Replies in a channel's threads go out through that channel (see Channels below). Set `createRuntime({ deliver })` for everything else. It covers every top-level run, whether it started from `client.run`, a schedule, or resumed after an approval or answer. When a run ends, `deliver` gets `{ type: "reply", result }`; when it waits on a person, `{ type: "wait", wait }`; when that wait is settled or expires, `{ type: "settled", status, wait }`; and when a tool or agent shows a widget, `{ type: "widget", name, data }`. Channel handlers also send `{ type: "notice", text }` for their own short replies. Every item carries `id`, `scope`, and the `thread` and `audience` when the run has them, and `channel` and `place` in a channel's thread.

```ts
const runtime = createRuntime({
    agents: [helper],
    store,
    async deliver(item) {
        switch (item.type) {
            case "reply":
                if (!item.shown) await chat.post(item.id, item.thread, item.result.text);
                break;
            case "wait":
                await chat.card(item.id, item.thread, item.wait);
                break;
            case "settled":
                await chat.updateCard(item.id, item.thread, item.wait.id, item.status);
                break;
            case "widget":
                await chat.widget(item.id, item.thread, item.name, item.data);
                break;
            case "notice":
                await chat.post(item.id, item.thread, item.text);
                break;
        }
    },
});
```

Here `chat` is your own sending code. A reply or wait is written to an outbox in the same store save as the run's last event, then sent. A `deliver` that throws is logged and tried again after 30 seconds, then twice as long each time up to an hour, and kept as dead after 10 tries. Deliveries are at least once, and `id` (`<run>:<seq>`) stays the same across retries, so deduplicate on it.

## Adapters

- Model providers: `anthropic()` from `@agentkit/sdk/anthropic` uses the optional `@anthropic-ai/sdk` peer. `openai()`, `google()`, `xai()`, `openrouter()`, `ollama()` and `openaiCompatible()` from their subpaths use `fetch` and need nothing installed. They share option names: `effort`, `thinking: "summarized"` to stream readable thinking, `cache` (default true), `maxTokens`, `rates` to replace the catalog's prices (dollars per million tokens), and `body` for provider fields merged into the request, typed per provider. An agent's `effort` overrides the provider's, and a level a model doesn't take is rounded to the nearest one it does, with one warning at startup. A model outside the catalog needs `rates`. Each call's cost comes from the provider, including long-prompt rates, cache reads and writes, and the cost OpenRouter and xAI report. `client.models.list()` lists the catalog's models with whether a key resolves for the scope and which roles use them. See the model layer guide in the repository for how stops, refusals, errors and reasoning replay map per provider.
- `@agentkit/sdk/postgres` takes `postgres({ pool, schema })`. Use a host-owned `pg` pool and run `await store.migrate()` once before starting workers. Install `@types/pg` for TypeScript. Grant access to the SDK schema only to the trusted host. Run snapshots contain prompts, results and reviewer data.
- `@agentkit/sdk/testing` provides `scriptedModel` and `toolCall` for deterministic model turns, and `providerContract` with the cases a custom `ModelProvider` should pass. A provider reports each call's `cost` in its `done` chunk and its `capabilities`; `price()` and `structuredOutput` were removed before 0.1.0.

`Store` and `Durable` are exported with their record types for anyone writing their own store or durable driver. A custom store must meet the contract the built-in stores are tested against (`tests/unit/storage/store.test.ts` in the repository; the suite isn't exported from the package yet), store and return plain JSON, and expect the runtime to check what it reads: a malformed record, or a value JSON would change (a `Date`, `NaN`, a function, `undefined` in an array), throws `invalid_record`. Both interfaces may change in a minor release before 1.0.

## Limits and errors

`limits: { steps, dollars, time, onLimit }` defaults to 20 steps and 10 minutes. `steps` counts every model call. With the default `onLimit: "answer"`, the last allowed call can't use tools and asks the model to summarize its progress. A reply cut off by the output cap or the context window keeps its partial text, and so does a refusal.

A run that ends as `limit` or `failed` carries a stable `code` (`step_limit`, `model_error`, `model_refused`, `invalid_output` and others) and an `error` message that is safe to show the run's user. Everything the SDK throws is an `AgentkitError` with a `code`, so hosts can map errors to responses without matching text. Errors from your own code reach the run's result only by class name. Pass `createRuntime({ logger })` with `warn(data, message)` and `error(data, message)`, such as pino or `console`, to see the full errors: model retries and fallbacks, tool failures, tools that finish after being stopped, and failed runs.

When a model call fails while streaming, the runtime retries it or moves to the next model in the agent's list and emits an `error` event with `willRetry: true`. Drop any text streamed since the last `step` event when you see it.

Event payloads are stored in run logs, so their shapes are fixed for 0.1.0. Every event has `run`, `seq`, `at`, `agent` and, inside a subagent, `parent`. The types are `start`, `text`, `thinking`, `call`, `progress`, `result`, `check`, `wait`, `handoff`, `step`, `error`, `memory`, `done`, and `prompt` when `tracePrompts` is on; `EventData` in the type declarations lists each one's fields.

## Conversations and delegation

A thread defaults to private. On first use, `{ thread: "orders", audience: "shared" }` creates a shared thread. Configure `authorize(scope, { kind, id, write })` to check access to shared threads and shared memories. The default denies shared access. Set `canRun(scope, target)` to recheck membership on worker dispatch, delegation and resume. The host remains responsible for authentication.

- Use `client.threads.add(id, { text, id: deliveryId })` for backfill. Page backwards with `client.threads.messages(id, { before: messageId, limit: 40 })`. PostgreSQL serializes turns with a queue table, so a waiting turn holds no connection. Waiting on a person releases the turn.
- Set `memory: "user"` on an agent (short for `memory: { memories: "user" }`) to recall personal memories in private conversations. Use `client.memory.add({ text })`, `.search({ query })`, `.list()`, `.update(id, { text })` and `.delete(id)`. For model tools (`add_memory`, `delete_memory`, `search_memories`, `list_memories`), use `memory: { memories: { per: "user", tools: true } }`. Workspace and agent memories require host permission for `workspace:<workspace>` or `agent:<name>`. History defaults to 40 messages. Use `memory: { history: { recent: 20, search: true } }` for searchable history.
- `approve(id, { remember: true })` can store a grant for the same scope, agent, thread, tool, effect and exact validated input. Edited, delegated, contextual, workflow and named-reviewer approvals cannot create grants. Policy, forced review and object rules take precedence. Use `client.grants.list()` and `.delete(id)`.
- Declare `subagents: [specialist]` to offer `ask_specialist({ task })` when the agent is named `specialist`. The parent receives the answer, usage and cost. Child tool calls respect parent restrictions. Only top-level agents listed in `agents`, or returned by `loadAgent`, can be started directly. Workflows use `ctx.agent(registeredAgent, task)`, which resolves to the agent's typed output, or `ctx.agent("name", task)` for a registered or loaded agent by name. Each call has the agent's own limits, or `ctx.agent(agent, task, { limits })` in their place.
- Declare `handoffs: [specialist, person("support")]` to transfer a thread. The next call by agent name follows the holder. An explicit agent object selects that agent. Channels record subsequent messages after a handoff to a person.

## Durable workers

Install `pg` and the optional Temporal peers listed in the manifest. Use a separate task queue per application. Both the web process and worker load the same configuration and share the same database and schema.

```ts
import { createRuntime } from "@agentkit/sdk";
import { postgres } from "@agentkit/sdk/postgres";
import { temporal, createWorker } from "@agentkit/sdk/temporal";

const store = postgres({ pool, schema: "orders_sdk" });
await store.migrate();
// For Temporal Cloud add tls and apiKey, or pass your own connection and nativeConnection.
const durable = temporal({ address: "127.0.0.1:9406", taskQueue: "orders" });
const runtime = createRuntime({ agents: [assistant], store, durable });

// In the worker process
const host = await createWorker(runtime);
try {
    await host.worker.run();
} finally {
    await host.close();
    await durable.close();
}
```

Use `runtime.for(scope).schedules.add(assistant, { every: "1h", input: "Check orders" })`. A schedule added through `runtime.workspace(id)` runs with no user, so its agent can't use personal memories, and tools see `ctx.user` as undefined. Its approvals go to the workspace client (`runtime.workspace(id).approve(waitId)`), or to the people an `approvers` label names. Choose one of `every`, `cron` or a future `at` Date, and pass `timezone: "America/Vancouver"` (any IANA name) to run a cron in local time; it defaults to UTC. The same client exposes `list()`, `pause(id)`, `resume(id)`, `runNow(id)` and `delete(id)`; `runNow` on a paused schedule throws `conflict`. The default `overlap: "skip"` drops a fire while the last run is still going or waiting on a person. Use `overlap: "buffer"` to keep one pending occurrence. Temporal uses whole seconds for `at` and rounds a fractional instant up to the next second. Fires missed while workers were down run within `catchup` (default `"1h"`). Schedules need a durable driver: without one, `schedules.add` throws `unavailable`.

Each activity executes a segment of the engine against versioned checkpoints. A workflow replays its journal when it wakes, so await each `ctx` call before the next (`Promise.all` over them throws), name steps consistently and put I/O inside `ctx.step` or `ctx.tool`. Journal entries are keyed by name (`step.<name>`, `agent.<agent name>`, `tool.<tool name>`) and those keys are persisted. Renaming a step, agent or tool that an in-flight workflow has already recorded makes its replay fail with `replay_mismatch`, so treat the names as part of the stored data. Recorded values go through JSON, so a `Date` from a step comes back as an ISO string, on the live run too. A failed step, tool or agent is recorded and throws the same error on replay, so a workflow can catch it. `ctx.now()` is recorded and moves on after a sleep. Gate changes to a deployed workflow with `ctx.patched(id)`, and end long loops with `ctx.continueAsNew(input)`. Only tool calls pass through guardrails. Inputs require synchronous schema validation. Use `ctx.sleep` and `ctx.until` for timers. Workflows have no time limit unless they set `limits: { time }`.

Reads and tools with `retry: true` may run again after worker loss, and so may `ctx.step` unless it passes `{ retry: false }`. Make providers deduplicate by `ctx.callId`. If the worker dies during an unsafe write or a `retry: false` step, the run fails with code `unknown_outcome` and the operation ID. Check the provider's receipt, then call `client.runs.reconcile(id, { output })`, `{ error }` or `{ retry: true }` to continue the run. Pass the original tool output to reconciliation. Its output schema and `afterTool` checks still apply. A reviewer may need to approve the result before the agent sees its `toModel` projection. A job that keeps failing ends the run as `failed`. Workers resubmit jobs that were saved but never reached Temporal; `client.runs.recover(id)` does it for one run. See `.docs/operations/durable.md` for timeouts, retries and deploys.

A durable run's events reach the caller from committed checkpoints, so text arrives a step at a time rather than token by token.

## Channels and local development

- `@agentkit/sdk/channels` has the built-in channels, `slack({ token, secret })`, `linq({ token, secret, batch? })` and `web()`, which you register with `createRuntime({ channels })`. `handler(runtime, name, options)` mounts one as a Fetch handler; it needs a `Runtime` from `createRuntime` without a fixed `scope`. Webhook handlers read at most 1 MB, check the signature, call `identify({ channel, team, sender, place, request })`, record a receipt per event so a platform retry starts nothing new, and answer once the run is saved and accepted, which keeps Slack inside its three seconds. A sender `identify` doesn't know is answered 200 with `{ ok: false }`, so the platform doesn't retry. Replies then go out through the channel: Slack streams them into the thread and edits in the final text, Linq shows typing and splits replies into SMS bubbles, and the web handler streams parts over SSE.
- Each thread records the channel that started it, and replies go there. Waits are drawn as widgets: a Block Kit card with Approve, Decline and Ask for changes on Slack, and a text such as "Reply YES to approve or NO to decline." over SMS. A typed YES answers approvals for `read`, `write` and `send` effects only; `pay` and `delete` need a button or, on a private channel without buttons, a signed link from `createRuntime({ approvalLinks })`. Linq handles STOP and the other carrier keywords, START and HELP, and nothing but those replies reaches a person who opted out. `beforeSend(message, scope, place)` can drop or hold a message, for example for quiet hours on SMS only, using `message.channel` and `message.kind`.
- `handler(runtime, "web", { agent, identify, trace?, threads? })`, where `identify(request)` returns `{ workspace, user }` or null. Supply a trusted session resolver, origin checks and request limits. POST `{ thread, text }` to `/messages`, with `Accept: text/event-stream` for streaming. GET `/events?run=<id>&after=<seq>` (or a `Last-Event-ID` header) streams stored events after that sequence. POST `{ verb: "approve" | "decline" | "answer" }` to `/waits/<id>`, and `{ thread, widget, action }` to `/actions` for a widget's button. Without `trace`, streams carry `start`, `text`, `status`, `widget`, `step`, `done` and retry `error` events.
- Tools and agents can show widgets: `widget({ name, text, layout })` with a required text form and an optional `card(...)` layout, then `tool({ show })` or `agent({ output, show })`. Agents take files as input, `client.run(agent, { text, files })`, and files people send on Slack or Linq reach models that read images or PDFs. `@agentkit/sdk/react` has `useChat`, unstyled primitives and a styled `<Chat>`, with React as an optional peer. See `.docs/guides/channels.md` for the full flow and for writing your own channel with `channel()` and `channelContract`.
- In the repository run `pnpm playground`. From the installed package import `demo` and `playground` from `@agentkit/sdk/playground` and call `await playground({ ...demo(), port: 9413 })`. The demo runs entirely on loopback with local data. The speaker switcher is for development. Use only test identities, data and tools. Full traces can include prompts, history and raw outputs. Prompt logging is opt-in via `tracePrompts: true` and enabled in the demo.

## Deployment boundaries

Events, waits, messages and memories have their own rows and indexes, listings are paged, and live events use `LISTEN/NOTIFY` on one connection per store. The store applies numbered migrations on first use. Use `postgres({ pool, migrate: false })` to check the schema version at runtime and run `await store.migrate()` during deployment. Start with an empty SDK schema or one managed by `sdk_migrations`. Unversioned preview tables require a fresh schema. Restrict database access to the application role.

For a single product, omit `app`. Supply the product's existing pool to `postgres({ pool })`. The SDK creates its own tables in the `agentkit` schema by default. If several products use the same database and need independent data, give each its own schema and restrict each database role to its product's data.

Use `app` only to route work between runtimes that intentionally share user data in one store, for example `createRuntime({ app: "support", agents, store })`. Keep the name stable across restarts, use it on all corresponding workers and use a separate Temporal task queue for each app. Runs, events, usage, waits, grants, schedules and incoming delivery receipts are scoped to the app. Existing grants and schedules without an app belong to the unnamed runtime. Drain or recreate those schedules before switching names. Users approve matching actions again in a newly named app.

Threads, memory, channel consent and account deletion still use workspace and user identity across the store. Custom stores must apply the `app` filter before pagination and preserve app identity on wait rows.

Without a durable driver, a runtime that starts with a persistent store looks for in-process runs whose runtime stopped (no heartbeat for 60 seconds): a run cut off mid-segment ends as `failed` with code `interrupted`, and a run waiting on a person is adopted, so one live runtime holds its expiry timer. Temporal persists expiry and workflow sleeps.

When an agent pauses for output review, the SDK saves the tool's model-facing value with the checkpoint. The reviewer can see the original output. Removing the tool before approval fails the run with `replay_mismatch`. Finish pending reviews before deploying incompatible tools. Use `ctx.patched()` when changing workflow IDs or step order in an active workflow.

Test recovery and account erasure in your environment before moving traffic. Delete schedules and resolve active runs before calling `client.erase()`. Erasure removes the person's attributed shared turns and wait answers from other users' runs. Exact text matches are scrubbed in runs whose recorded history or recalled memories include that text from the person. New runs retain the source of recalled workspace notes so erasure can remove historical copies after the note changes or is deleted. Older records may lack attribution for notes already removed before upgrading. External credentials, backups, downstream data and text a model rewrote in other users' runs require separate handling.

## Not built yet

These appear in the design notes under `docs` but aren't in 0.1.0: OAuth connection flows and tool packs, MCP, OpenTelemetry, memory learning and embeddings, the `agentkit` CLI and worker command, test scenarios and evaluations, parallel tool calls, an in-process schedule driver, token-by-token streaming for durable runs, and Teams, WhatsApp and email channels.
