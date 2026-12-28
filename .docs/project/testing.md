# How the repo is tested

Start with the [end-to-end harness](#end-to-end-harness) for the runnable scenarios and coverage matrix. The local suites below run without live model keys.

## Executable documentation

Run `pnpm docs:check` to check documentation links, anchors, TypeScript syntax and example coverage. With the stack running, `pnpm test:examples` builds the package and runs every file in [examples](../../examples/README.md) in a new process. These also run as part of `pnpm test:sdk`.

## Suites

Unit tests mirror the SDK source tree under [tests/unit](../../tests/unit). Only unit tests import implementation modules directly. Product flows in [tests/e2e](../../tests/e2e) exercise public entry points. Both suites read provider response fixtures from [tests/fixtures](../../tests/fixtures). To run one group, use `pnpm test:unit tests/unit/core`.

| Suite          | What                                                                                                                                                                                                                                                                                                                                                                                                     | Runs                                                              |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Unit           | `tests/unit/**/*.test.{ts,tsx}`: the engine's `step`, the tool pipeline, guardrails and plugins, workflows and the journal, data access and erasure, the Anthropic adapter against a fake client, the OpenAI, xAI, Gemini, OpenRouter, Ollama and compatible adapters against fixtures served through `fetch`, the provider contract, the catalog's staleness, and channels with locally signed requests | `pnpm test:sdk` in CI, with a 90% line coverage gate on `sdk/src` |
| Store contract | One suite run on `memoryStore()` and on Postgres, including migrations, two pools, the lock queue and live events (`store.test.ts`, `events.test.ts`)                                                                                                                                                                                                                                                    | With the unit tests; Postgres from `pnpm stack:up` locally        |
| End to end     | `tests/e2e/sdk.e2e.test.ts` (the official Anthropic client against a local scripted HTTP stream, real Postgres), `sdk-durable.e2e.test.ts` (real Temporal and Postgres: a killed worker, safe retry with the same key, expiry, cancellation, schedules and history replay)                                                                                                                               | `pnpm test:sdk` in CI                                             |
| Playground     | `tests/e2e/sdk-playground.e2e.test.ts`: Playwright and Chromium against the demo, approval and decline, trace inspection and speaker isolation                                                                                                                                                                                                                                                           | `pnpm test:sdk` in CI                                             |
| Package        | `pnpm pack:sdk` builds and packs the SDK, installs it offline into an empty project, type-checks and runs `tests/sdk-consumer`, and checks the type cases the API must reject                                                                                                                                                                                                                            | In CI, on Node 24 and on the CI job's Node                        |
| Live models    | `tests/e2e/quality.e2e.test.ts`: two synthetic tasks per enabled provider, only with `AGENTKIT_LIVE=1` and the provider's key                                                                                                                                                                                                                                                                            | `pnpm models:live` manually or weekly by opt-in                   |
| Repo           | Lint, format and typecheck (`pnpm check`), plus `tests/repo` checks such as the lint policy and SDK types                                                                                                                                                                                                                                                                                                | In CI                                                             |

Unit and end-to-end projects each create a fresh PostgreSQL database per invocation and drop it at teardown. The worker inherits the end-to-end database URL. The harness uses only the local Compose stack. Application databases and migrations belong to their host projects.

## Business scenarios

- [Customer operations](../../tests/e2e/sdk.e2e.test.ts) uses a [local HTTP service](../../tests/support/business-server.ts) with PostgreSQL tables. A finance agent checks a replacement manager after restart, races duplicate approvals and retries a refund after the service commits but returns 503. Assertions cover the actor, retry key, usage and single payment. A booking workflow handles a slot taken during approval, asks for another time and sends one reviewed email to the workspace's CRM contact.
- [Channel handoff](../../tests/e2e/sdk-channels.e2e.test.ts) follows an SMS thread through the web client and exercises a queued message, human ownership, widget presses and explicit host resumption.
- [Concurrent requests](../../tests/support/model-server.ts) can use an ordered exchange list when call IDs are unique. For independently advancing chats, pass `{ conversations: [{ matches, steps }, ...] }`. Exactly one predicate must match each request. Calls are tracked within that conversation, including when another conversation reuses the same ID. `forbid` checks decoded values including JSON embedded inside tool results.

## Reliability and load

Every PR runs a short version of each of these scenarios against the disposable test stack.

- [Concurrent dispatches and isolation](../../tests/e2e/scale.e2e.test.ts) starts 200 runs across four SDK runtimes sharing a 16-connection pool. Two other clients race to approve each request. An unconstrained table must contain exactly the intended 200 writes. The model is scripted to keep provider quotas and latency out of the measurement. A second scenario shuffles 36 people across six workspaces, probes foreign IDs, then checks actual sends after declining, remembering, revoking and erasing. Set `AGENTKIT_TEST_SEED` to replay the shuffle.
- [Storage recovery](../../tests/e2e/resilience.e2e.test.ts) terminates sessions and breaks the TCP connection during a blocked approval. It checks immediate and graceful shutdown during approvals, expiry after a blocked write, and Temporal outbox recovery after a database outage. It also upgrades a [synthetic v3 snapshot](../../tests/fixtures/postgres-v3.sql) and checks the saved events, interrupted read, pending approval and final write. The fixture uses SDK-generated data with the v4 columns and migration marker removed. It represents the earlier schema, with no historical release binary involved.
- [Durable execution](../../tests/e2e/sdk-durable.e2e.test.ts) distributes 100 concurrent invoice jobs across two workers. A separate recovery case kills two Temporal workers in succession, checks the retry key across processes and reconciles an uncertain write.
- [Account erasure](../../tests/e2e/sdk.e2e.test.ts) pauses after a shared thread or memory lookup, restarts the runtime and erases a teammate. The next HTTP request to the model must retain the other author’s information and omit the deleted rows.
- [React chat](../../tests/e2e/sdk.e2e.test.ts) interrupts a stream and tests approval and decline through Chromium, Firefox and WebKit, checking the resulting database rows.

Run `pnpm test:soak` after `pnpm stack:up` to repeat the dispatch batch for 15 minutes, as in the [nightly workflow](../../.github/workflows/soak.yml). Use `AGENTKIT_SOAK_MINUTES=2 pnpm test:soak` for a shorter pass. Each round recreates the runtimes and schema, reuses the pool and checks all connections return. JSON output reports p95 times in milliseconds for reaching a wait and settling both decisions, completed runs per second, schema-specific SQL statements per run from `pg_stat_statements`, and process RSS in MiB.

The regression limits are 12 seconds per p95, over 10 completed runs per second, under 100 schema-specific statements per run and under 256 MiB of RSS growth from the first round. They allow for shared CI runners. Measure production capacity separately with your actual providers, database and workload.

## Opt-in live checks

[Order evaluation](../../tests/e2e/quality.e2e.test.ts) checks that a support assistant reads exactly the corrected order once and returns its exact status and day. Normal CI uses a local HTTP model server with a correct answer and four intentionally bad responses to test the scoring. A second task checks a proposed cancellation for the corrected order, declines it and checks that the assistant reports the order as kept without another attempt. Live runs vary the order number and facts. These narrow tasks cannot establish general model quality.

With PostgreSQL running, set only the keys you want to test and run `pnpm models:live`. For local Ollama, set `AGENTKIT_LIVE_OLLAMA_MODEL` to an installed model. Missing providers skip. Each enabled provider gets two synthetic tasks with a four-step limit and a $0.05 SDK limit per task. A call can exceed the limit before usage is reported. Apply a billing cap at the provider.

The [live workflow](../../.github/workflows/live.yml) uses test keys in the `live-models` environment on main. Protect that environment before enabling it. Run manually with explicit cost approval or set the repository variable `AGENTKIT_SCHEDULE_LIVE=true` to opt into weekly calls. The workflow requires at least one key. Pull requests never receive these credentials.

## The scripted model

`scriptedModel(script, usage?, options?)` in `@agentkit/sdk/testing` plays back one entry per model call, in order. It implements `ModelProvider`, so nothing else knows it's a fake, and it keeps every request it received in `requests`.

An entry is one of:

- a string, the reply text;
- a list of blocks, such as `[toolCall("billing_refund", { invoice: "88", amount: 80 })]`;
- an `Error`, thrown instead of a reply;
- a `Reply`: `{ content, stop?, usage?, refusal?, fail? }`, where `fail` is thrown after the text has streamed, like a dropped connection;
- a function that gets the request and returns any of the first, second or fourth forms.

Text blocks stream as `text` chunks; thinking blocks are returned in the reply's content but not streamed. The stop defaults to `tool_use` when the content holds a tool call and `end_turn` otherwise. Usage defaults to one input and one output token, and the cost to 0. `options` sets `id`, `price` (a function from usage to dollars, reported as `done.cost`) and `capabilities`, such as `{ output: true }` to receive the output schema as structured output. A call past the end of the script throws an `internal` error.

```ts
import { agent, createRuntime, type Tool } from "@agentkit/sdk";
import { scriptedModel, toolCall } from "@agentkit/sdk/testing";

declare const refund: Tool;

const model = scriptedModel([
    [toolCall("billing_refund", { invoice: "88", amount: 80 })],
    (request) => (request.messages.length > 2 ? "Refunded." : "Nothing to refund."),
]);
const support = agent({ name: "support", instructions: "Handle refunds.", model, tools: [refund] });
const client = createRuntime({ agents: [support], scope: { workspace: "acme", user: "maya" } });
const result = await client.run(support, "Refund $80 on 88").result;
```

## The provider contract

`providerContract({ make, skip? })` returns the cases every `ModelProvider` should pass, as `{ name, scenario, run }`, so any test runner can run them. `make(scenario)` returns the provider wired to a fake server for that scenario, and the request bodies it sent as text. The scenarios are listed in [models](../models.md#writing-a-provider). The Anthropic, OpenAI, xAI, Gemini, OpenRouter, Ollama and compatible adapters and the scripted model all run it in their unit tests; the scripted model skips `abort`, `replay`, `sibling`, `dropped` and `unfinished`, and Ollama skips `replay` because its reasoning isn't sent back. The fixture server in `test-support.ts` builds `dropped` and `unfinished` from each adapter's `text` fixture, cut halfway.

## End-to-end harness

Run `pnpm stack:up`, install the Playwright browsers once with `pnpm --filter @agentkit/tests exec playwright install chromium firefox webkit`, then run `pnpm test:e2e`. To focus on provider protocols and the order assistant, run `pnpm test:e2e tests/e2e/sdk-models.e2e.test.ts tests/e2e/sdk.e2e.test.ts`. Use `pnpm verify` for the full repository, including the packed consumer.

### How one assistant runs

Follow [order 42](../../tests/e2e/sdk.e2e.test.ts) through both the in-process runtime and separate Temporal and web runtimes. The web runtime in the Temporal test gets a server that expects zero requests. Only the worker may call the model.

1. Seed two workspaces with order 42. Maya in North asks for an update. The model endpoint checks the prompt, instructions, allowed tools and integer lookup schema, then streams a lookup call.
2. The lookup reads PostgreSQL. The server checks the original call ID, input and projected result, rejects private fields and builds a draft from the returned status. Shipped and delayed orders require different posts.
3. The in-process test checks the pending wait, a denied self-approval, a reviewer in South and an empty posts table. It closes the first runtime, then races two fresh reviewers in North.
4. One reviewer wins. The other gets `already`. The posts table has no deduplication, so a duplicate write fails the assertion. The row belongs to Maya. The next HTTP request must contain the successful result before the model confirms the post.
5. Reconnect at the last event sequence. Check the reviewer, thread, final result and token totals. Separate cases cover a decline, invalid edits, a second review and a click on the old request. A delegated reviewer reads the new wait through their inbox and cannot read the requester's run.

### Local provider API

[model-server.ts](../../tests/support/model-server.ts) uses Node HTTP and assertions. Each endpoint has a loopback port, synthetic credentials, ordered exchanges and a request history. Use a separate conversation predicate for each overlapping chat on the same endpoint. Workers receive their own endpoint configuration. Keep business logic and tool definitions beside the test.

```ts
const api = await modelServer("anthropic", "claude-sonnet-5-5", [
    {
        prompt: "Find my parcel",
        tools: ["locate"],
        reply: { id: "parcel", name: "locate", input: { id: 42 } },
    },
    {
        result: { id: "parcel", content: { status: "shipped" } },
        forbid: ["internalNote"],
        reply: "Your parcel shipped.",
    },
]);
onTestFinished(api.close);

const model = anthropic("claude-sonnet-5-5", {
    apiKey: api.apiKey,
    baseURL: api.baseURL,
    maxRetries: 0,
});
```

A step can inspect the native request with `check`, generate a reply from the actual tool result, serve a wire fixture, return an HTTP error, truncate or disconnect the stream, or pause until the client cancels. The server splits SSE delimiters, arguments and UTF-8 bytes across writes. Assertions run before a success response. A mismatch fails teardown even if the application retries or ignores HTTP errors. Teardown also checks unused exchanges and unfinished responses. Use synthetic data throughout. A failing test may print the mismatched fields.

[Provider scenarios](../../tests/e2e/sdk-models.e2e.test.ts) exercise the public factories and check the outgoing protocol independently of the SDK serializers.

| Path             | Adapters                       | Evidence                                                                                                 |
| ---------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Messages         | Anthropic                      | API version, authentication, system blocks, tool schema, projected results, incremental JSON and usage   |
| Responses        | OpenAI, xAI                    | Instructions, function call IDs, argument strings, results, streamed items and completion                |
| Gemini           | Google                         | Model in URL, key header, function declarations, parts, signature replay, result names and finish reason |
| Chat Completions | Compatible, OpenRouter, Ollama | Messages, indexed arguments, tool IDs, finish reason, usage and anonymous local Ollama requests          |

All seven adapters run the inventory lookup and a shipment correction. A reviewer edits the proposed notice, restarts the runtime and approves the correction twice. PostgreSQL must contain exactly one send by the requester. Each adapter also exercises 429 retry, truncation after a tool, fatal rejection, socket cancellation and structured output repair. Native fixtures for OpenAI, xAI, Google, Ollama and OpenRouter cover refusal, token and context limits and two calls with distinct results. Additional cases exercise switching providers, a dropped socket and invalid arguments. Negative controls submit an incorrect ID, empty result, private field, unoffered tool and extra request, and close a server with an unused exchange.

### Coverage by product flow

Choose the entry point a person or consuming product actually uses. For a browser journey, drive the rendered controls. For Slack or SMS, start with a signed inbound event and inspect the delivered messages and cards. For an application built on the SDK, use the exported client or install the tarball. Check the user-visible outcome and its independent effects, including records and messages that should **not** exist.

The [browser harness](../../tests/support/browser.ts) bundles the public React components for production and loads them from a [local HTTP app](../../tests/support/sdk-channels.ts). It reports uncaught errors across tabs. The host supplies session identity, a calendar connection callback and the landing page for signed links. The SDK handles chat, wait rendering, decisions and event replay. The tests use local provider endpoints and disposable data.

To run the interactive surfaces after setup, use the following command. These same cases run once in the regular E2E job.

```sh
pnpm test:e2e tests/e2e/sdk.e2e.test.ts tests/e2e/sdk-channels.e2e.test.ts \
    tests/e2e/sdk-linq.e2e.test.ts tests/e2e/sdk-slack.e2e.test.ts tests/e2e/sdk-playground.e2e.test.ts
```

| Product flow           | Executable evidence                                                                                                       | What is checked                                                                                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| First assistant        | [Installed package](../../tests/sdk-consumer/consumer.ts) and [return desk](../../tests/sdk-consumer/postgres.ts)         | Offline install, model alias over HTTP, explicit migrations, approval, one product write and a fresh Node process reading the run                      |
| Support desk           | [User flows](../../tests/e2e/sdk.e2e.test.ts)                                                                             | Identical users in two schemas, shared data under different app names, wait, run and grant visibility                                                  |
| Account settings       | [Customer export and erasure](../../tests/e2e/sdk.e2e.test.ts)                                                            | Select a model role, correct a preference, search, refuse erasure during review, export own data after restart, erase, then start clean                |
| Workspace oversight    | [Workspace and customer clients](../../tests/e2e/sdk.e2e.test.ts)                                                         | Compare usage, inspect run and wait metadata, deny access to private content and prevent the workspace from approving for the customer                 |
| Order updates          | [User flows](../../tests/e2e/sdk.e2e.test.ts)                                                                             | Approval race, edit, decline, reviewer privacy, tool projection, replay and worker parity                                                              |
| Calendar concierge     | [Browser and booking flows](../../tests/e2e/sdk.e2e.test.ts)                                                              | Answer by keyboard, pick a calendar, connect across restart, settle all three waits. A separate booking handles a conflict and verifies one email      |
| Finance assistant      | [User flows](../../tests/e2e/sdk.e2e.test.ts)                                                                             | Threshold, decline, actual credited amount, dynamic loading, company plugin blocking a refund and screening streamed output                            |
| Incident coordinator   | [User flows](../../tests/e2e/sdk.e2e.test.ts)                                                                             | Subagent lookup, handoff, restart, shared thread, personal memory excluded                                                                             |
| Meeting assistant      | [User flows](../../tests/e2e/sdk.e2e.test.ts)                                                                             | Typed extraction, assignment, approval, task persistence without repeating either agent                                                                |
| Personal assistant     | [User flows](../../tests/e2e/sdk.e2e.test.ts)                                                                             | Recall, grant reuse and revocation, erasure after source deletion, historical prompt scrubbing                                                         |
| Research and inventory | [Provider scenarios](../../tests/e2e/sdk-models.e2e.test.ts)                                                              | Provider fallback, schema repair, limits, cancellation, token and dollar totals, one read after retry                                                  |
| Web chat               | [React and PostgreSQL](../../tests/e2e/sdk.e2e.test.ts)                                                                   | Recover an interrupted reply, approve or decline a post in three engines. Stop reading, reauthenticate and continue after reload in Chromium           |
| Support inbox          | [Browser and headless clients](../../tests/e2e/sdk-channels.e2e.test.ts)                                                  | Answer an older approval after another turn, observe a decision from another device, switch cases and recover after a session expires                  |
| Playground             | [Local demo](../../tests/e2e/sdk-playground.e2e.test.ts)                                                                  | Reload a pending approval, inspect earlier traces, switch speakers with an unsent draft and decline another request                                    |
| Scheduled digest       | [Durable execution](../../tests/e2e/sdk-durable.e2e.test.ts)                                                              | Delays, expiry, schedules, lost activity reply, cancellation and replay                                                                                |
| Fulfilment             | [Worker process](../../tests/support/sdk-worker.ts) and [recovery](../../tests/e2e/sdk-durable.e2e.test.ts)               | Kill after a committed post, stable retry key, unknown outcome, manual reconciliation, protected receipt                                               |
| Slack                  | [Native events](../../tests/e2e/sdk-slack.e2e.test.ts) and [order cancellation](../../tests/e2e/sdk-channels.e2e.test.ts) | Mention, DM, stream, corrections, retry, restart. Click a card and verify approval changes only the selected order once. Decline leaves both unchanged |
| SMS                    | [Linq](../../tests/e2e/sdk-linq.e2e.test.ts)                                                                              | Typing, batching, attachments, receipts, consent, text approval and a signed payment link. Two tabs submit opposing decisions. Only the first counts   |
| SMS to web             | [Shared conversation](../../tests/e2e/sdk-channels.e2e.test.ts)                                                           | Follow a private SMS thread through a web card, human handoff and explicit resume. No extra text goes to the phone                                     |
| Delivery service       | [Cross-channel](../../tests/e2e/sdk-channels.e2e.test.ts)                                                                 | Custom pager, drop, hold, failed send, outbox restart and retry                                                                                        |

The packed PostgreSQL case runs in `pnpm verify` and the CI end-to-end job. It creates a disposable consumer database on the local stack. The product owns `public.returns` and the SDK writes its tables in the default `agentkit` schema. To repeat it after `pnpm stack:up`, run `AGENTKIT_CHECK_PACKED_POSTGRES=1 pnpm pack:sdk`. The default pack check needs no services. It runs the consumer before linking the optional database peer.

### Remaining coverage

- The interrupted React approval and decline flow runs in Chromium, Firefox and WebKit. The other browser flows use Chromium. Node V8 coverage omits code executed only inside a browser or a separate worker process. Review the journey assertions alongside the percentages.
- Slack and Linq use local transport simulators. Selected transport, recovery and load cases use scripted models. The playground uses its bundled demo. Browser account connection exercises the host contract without a live OAuth provider. The SDK ships the approval widget and signed-link API. A consuming product supplies its own landing page.
- Inventory, shipment corrections and common transport failures cover every adapter. Other business flows run on selected adapters. Full driver parity, every provider fault on every adapter, live calendar and payment sandboxes and replay of previous release histories remain additional work.
- The simulator checks orchestration and wire compatibility. It cannot measure a real model's choice of tool, factual accuracy or consistency. Live probes require explicit opt-in, synthetic inputs and a spending limit. Keep any evaluation of model quality separate from deterministic CI.

## Scope contract

- Type-check both startup and request binding. Both expose the same scoped operations. Reject partial scopes, calls on an unscoped runtime and a second binding on a scoped client. Repeat with JavaScript callers and empty IDs.
- Interleave requests for two users in one workspace and the same user ID in two workspaces. Mutate the source scope object after binding. Verify isolated reads, events, usage, writes and grants, including guessed IDs and attempted overrides.
- Queue work, create a schedule and restart during a wait. Verify each run keeps its initiating scope. A permitted reviewer can settle a wait through their own client. Record the reviewer and execute the tool as the initiator. Reject forged responders and cross-workspace answers.

## Suite conventions

- The store contract checks isolation on both stores, including access with a valid record ID from another scope.
- `pnpm test:sdk` runs each suite once. The E2E suite alone must cover 73% of SDK lines and 63% of branches. Vitest merges the two reports and enforces 92% of lines and 85% of branches overall. Raise the floors with new product flows toward 85% of lines and 75% of branches from E2E and 95% of lines overall.
- Prefer fake timers and Temporal's time skipping to sleeping on real time. A few tests still wait briefly on real time for asynchronous work.
- CI runs on pushes to `main` and on pull requests.
