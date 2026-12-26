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
| Live models    | `tests/unit/models/live.test.ts`: one real tool-using run per provider, only with `AGENTKIT_LIVE=1` and the provider's key                                                                                                                                                                                                                                                                               | `pnpm models:live` by hand, never on pull requests                |
| Repo           | Lint, format and typecheck (`pnpm check`), plus `tests/repo` checks such as the lint policy and SDK types                                                                                                                                                                                                                                                                                                | In CI                                                             |

Unit and end-to-end projects each create a fresh PostgreSQL database per invocation and drop it at teardown. The worker inherits the end-to-end database URL. The harness uses only the local Compose stack. Application databases and migrations belong to their host projects.

## Opt-in live checks

With PostgreSQL running, set only the provider keys you want to test in your shell and run `pnpm models:live`. These calls send synthetic order data and can incur charges. The [live workflow](../../.github/workflows/live.yml) runs on manual dispatch from main with explicit cost approval. Configure test keys in a protected `live-models` environment. Missing provider keys skip the corresponding tests. The normal CI jobs require no live provider secrets.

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

Run `pnpm stack:up`, install Chromium once with `pnpm --filter @agentkit/tests exec playwright install chromium`, then run `pnpm test:e2e`. To focus on provider protocols and the order assistant, run `pnpm test:e2e tests/e2e/sdk-models.e2e.test.ts tests/e2e/sdk.e2e.test.ts`. Use `pnpm verify` for the full repository, including the packed consumer.

### How one assistant runs

Follow [order 42](../../tests/e2e/sdk.e2e.test.ts) through both the in-process runtime and separate Temporal and web runtimes. The web runtime in the Temporal test gets a server that expects zero requests. Only the worker may call the model.

1. Seed two workspaces with order 42. Maya in North asks for an update. The model endpoint checks the prompt, instructions, allowed tools and integer lookup schema, then streams a lookup call.
2. The lookup reads PostgreSQL. The server checks the original call ID, input and projected result, rejects private fields and builds a draft from the returned status. Shipped and delayed orders require different posts.
3. The in-process test checks the pending wait, a denied self-approval, a reviewer in South and an empty posts table. It closes the first runtime, then races two fresh reviewers in North.
4. One reviewer wins. The other gets `already`. The posts table has no deduplication, so a duplicate write fails the assertion. The row belongs to Maya. The next HTTP request must contain the successful result before the model confirms the post.
5. Reconnect at the last event sequence. Check the reviewer, thread, final result and token totals. Separate cases cover a decline, invalid edits, a second review and a click on the old request. A delegated reviewer reads the new wait through their inbox and cannot read the requester's run.

### Local provider API

[model-server.ts](../../tests/support/model-server.ts) uses Node HTTP and assertions. Each endpoint has a loopback port, synthetic credentials, ordered exchanges and a request history. Give independent conversations separate endpoints when they can overlap. Workers receive their own endpoint configuration. Keep business logic and tool definitions beside the test.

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

All seven adapters run the same inventory scenario. Anthropic, OpenAI, Google and the compatible adapter also exercise 429 retry, truncation after a tool, fatal rejection, socket cancellation and structured output repair. Native fixtures for OpenAI, xAI, Google, Ollama and OpenRouter cover refusal, token and context limits and two calls with distinct results. Additional cases exercise switching providers, a dropped socket and invalid arguments. Negative controls submit an incorrect ID, empty result, private field, unoffered tool and extra request, and close a server with an unused exchange.

### Coverage by product flow

| Product flow           | Executable evidence                                                                                                                                        | What is checked                                                                                                                   |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| First assistant        | [Installed package](../../tests/sdk-consumer/consumer.ts) and [return desk](../../tests/sdk-consumer/postgres.ts)                                          | Offline install, model alias over HTTP, explicit migrations, approval, one product write and a fresh Node process reading the run |
| Support desk           | [User flows](../../tests/e2e/sdk.e2e.test.ts)                                                                                                              | Identical users in two schemas, shared data under different app names, wait, run and grant visibility                             |
| Order updates          | [User flows](../../tests/e2e/sdk.e2e.test.ts)                                                                                                              | Approval race, edit, decline, reviewer privacy, tool projection, replay and worker parity                                         |
| Calendar concierge     | [User flows](../../tests/e2e/sdk.e2e.test.ts)                                                                                                              | Question, credential connection, restart and another user's availability withheld from the model                                  |
| Finance assistant      | [User flows](../../tests/e2e/sdk.e2e.test.ts)                                                                                                              | Threshold, decline, actual credited amount, dynamic loading, company plugin blocking a refund and screening streamed output       |
| Incident coordinator   | [User flows](../../tests/e2e/sdk.e2e.test.ts)                                                                                                              | Subagent lookup, handoff, restart, shared thread, personal memory excluded                                                        |
| Meeting assistant      | [User flows](../../tests/e2e/sdk.e2e.test.ts)                                                                                                              | Typed extraction, assignment, approval, task persistence without repeating either agent                                           |
| Personal assistant     | [User flows](../../tests/e2e/sdk.e2e.test.ts)                                                                                                              | Recall, grant reuse and revocation, erasure after source deletion, historical prompt scrubbing                                    |
| Research and inventory | [Provider scenarios](../../tests/e2e/sdk-models.e2e.test.ts)                                                                                               | Provider fallback, schema repair, limits, cancellation, token and dollar totals, one read after retry                             |
| Web chat               | [Chromium flow](../../tests/e2e/sdk.e2e.test.ts) and [playground](../../tests/e2e/sdk-playground.e2e.test.ts)                                              | Interrupted SSE, React approval, post, speaker separation and trace                                                               |
| Scheduled digest       | [Durable execution](../../tests/e2e/sdk-durable.e2e.test.ts)                                                                                               | Delays, expiry, schedules, lost activity reply, cancellation and replay                                                           |
| Fulfilment             | [Worker process](../../tests/support/sdk-worker.ts) and [recovery](../../tests/e2e/sdk-durable.e2e.test.ts)                                                | Kill after a committed post, stable retry key, unknown outcome, manual reconciliation, protected receipt                          |
| Slack and SMS          | [Cross-channel](../../tests/e2e/sdk-channels.e2e.test.ts), [Slack](../../tests/e2e/sdk-slack.e2e.test.ts) and [Linq](../../tests/e2e/sdk-linq.e2e.test.ts) | Signed requests, buttons across restart, text to web continuation, attachments, batching, receipts and consent                    |
| Delivery service       | [Cross-channel](../../tests/e2e/sdk-channels.e2e.test.ts)                                                                                                  | Custom pager, drop, hold, failed send, outbox restart and retry                                                                   |

The packed PostgreSQL case runs in `pnpm verify` and the CI end-to-end job. It creates a disposable consumer database on the local stack. The product owns `public.returns` and the SDK writes its tables in the default `agentkit` schema. To repeat it after `pnpm stack:up`, run `AGENTKIT_CHECK_PACKED_POSTGRES=1 pnpm pack:sdk`. The default pack check needs no services. It runs the consumer before linking the optional database peer.

### Remaining coverage

- The focused Slack, Linq, and playground suites retain scripted models where they isolate channel behavior. The cross-channel and React approval cases use the HTTP endpoint.
- The inventory scenario covers every adapter. Other business flows run on selected adapters. Full driver parity, every provider fault on every adapter, real calendar booking, a provider-side payment sandbox and replay of previous release histories remain additional work.
- The simulator checks orchestration and wire compatibility. It cannot measure a real model's choice of tool, factual accuracy or consistency. Live probes require explicit opt-in, synthetic inputs and a spending limit. Keep any evaluation of model quality separate from deterministic CI.

## Scope contract

- Type-check both startup and request binding. Both expose the same scoped operations. Reject partial scopes, calls on an unscoped runtime and a second binding on a scoped client. Repeat with JavaScript callers and empty IDs.
- Interleave requests for two users in one workspace and the same user ID in two workspaces. Mutate the source scope object after binding. Verify isolated reads, events, usage, writes and grants, including guessed IDs and attempted overrides.
- Queue work, create a schedule and restart during a wait. Verify each run keeps its initiating scope. A permitted reviewer can settle a wait through their own client. Record the reviewer and execute the tool as the initiator. Reject forged responders and cross-workspace answers.

## Suite conventions

- The store contract checks isolation on both stores, including access with a valid record ID from another scope.
- Coverage gate on `@agentkit/sdk` at 90% of lines (`pnpm test:sdk`).
- Prefer fake timers and Temporal's time skipping to sleeping on real time. A few tests still wait briefly on real time for asynchronous work.
- CI runs on pushes to `main` and on pull requests.
