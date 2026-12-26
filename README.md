<img src="docs/brand/favicon.svg" width="46" height="46" alt="Agentkit">

# Agentkit

[![Preview](https://img.shields.io/badge/preview-0.1.0--rc.1-efb543)](CHANGELOG.md)
[![Node](https://img.shields.io/badge/Node-24%2B-287658)](packages/sdk/package.json)
[![MIT](https://img.shields.io/badge/license-MIT-334155)](LICENSE)

Build AI assistants in TypeScript that can **ask before acting, remember a conversation and resume work after a restart**. Use the same agent definitions in a Node process or on a Temporal worker.

[Get started](docs/getting-started.md) · [Examples](examples/README.md) · [SDK guide](packages/sdk/README.md) · [Architecture](docs/architecture.md) · [Release status](docs/status.md)

## Run your first agent

From a checkout with Node 26 and pnpm 10.33.2, run the [hotel concierge](examples/minimal.ts). It needs no accounts, keys or Docker.

```sh
pnpm install --frozen-lockfile
pnpm example minimal
```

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

You should see **Checkout is at noon.** The scripted provider makes this example repeatable. For an existing application, [install the preview tarball](docs/getting-started.md#use-it-in-another-project) and [choose a provider](docs/models.md). This preview has no npm release.

## Ask before sending

Run `pnpm example approvals`. Maya asks for an update on order 42. The agent reads the shipment, proposes a message and pauses. The test checks that nothing has been sent. After approval, a second click returns `already`.

```ts
const run = sdk.run(orders, "Check order 42 and send an update.", { thread: "order-42" });
const paused = await run.result;
const [review] = paused.waits;
```

A real application displays the saved draft to an authorized reviewer. When the reviewer confirms, the server calls `await reviewer.approve(review.id)` with the reviewer's scoped client. See the [full example](examples/approvals.ts) and [finance review with two people](examples/finance.ts).

## How it fits together

```mermaid
flowchart LR
    A[Your app] -->|authenticated identity| B[Scoped SDK client]
    B -->|run or resume| C[Runtime]
    C <--> D[Store]
    C --> E[Model]
    C -->|allowed| F[Tools]
    C -->|review needed| G[Saved wait]
    G -->|approve or decline| B
```

| Start with                                | Add when needed                                                                               |
| ----------------------------------------- | --------------------------------------------------------------------------------------------- |
| An agent with instructions and a provider | [Tools, policies and approval rules](docs/tools.md) for external actions                      |
| A client bound to one workspace and user  | [Shared threads](docs/threads.md), [memory](docs/memory.md) and [handoffs](docs/subagents.md) |
| In-memory state for one process           | [PostgreSQL](docs/storage.md) for persistence in your database                                |
| In-process execution                      | [Temporal](docs/durable.md) for durable workflows, recovery and schedules                     |
| A function call                           | [React web chat](docs/react.md), [Slack and Linq](docs/channels.md)                           |

Use Anthropic, OpenAI, Google Gemini, xAI, OpenRouter, Ollama or an OpenAI-compatible Chat Completions endpoint. Import adapters by subpath. Your host application owns authentication, authorization, credentials and deployment.

## Explore the demo

Run `pnpm playground` and open [the local playground](http://127.0.0.1:9413). Try an order update, inspect the trace, switch speakers and decline a draft. The demo uses synthetic data and includes raw prompts. Keep it local.

## Before deployment

Read the [deployment checklist](docs/deployment.md), [security guide](docs/security.md) and [known limits](docs/status.md#known-limits). External writes need idempotency. A crash can leave a result unknown. The SDK is a developer preview and its APIs may change.

## Development

Use Docker Compose for the PostgreSQL and Temporal suites. Run the following after installing dependencies.

```sh
pnpm --filter @agentkit/tests exec playwright install chromium
pnpm verify
pnpm stack:down
```

[Contributing](CONTRIBUTING.md) · [Testing](docs/testing.md) · [Security reports](SECURITY.md) · [Roadmap](ROADMAP.md) · [MIT license](LICENSE)
