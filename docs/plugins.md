# Plugins

Consumers extend agentkit in two ways: by swapping an implementation (a provider) or by adding behaviour (a plugin). Keeping them apart keeps both small.

## Providers: swap a part

Each is an interface or a function in `createRuntime`'s config. Ours are the defaults; anyone can write another.

| Part            | Ours                                                                                                          | Swap it for                     |
| --------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `ModelProvider` | `anthropic()` from `@agentkit/sdk/anthropic`                                                                  | Another model vendor, a gateway |
| `Store`         | `memoryStore()`, `postgres()` from `@agentkit/sdk/postgres`                                                   | Another database                |
| `Durable`       | none (runs in process), `temporal()` from `@agentkit/sdk/temporal`                                            | Another workflow engine         |
| Channels        | `slack()`, `linq()`, `web()` and your own `channel()`, mounted with `handler()` from `@agentkit/sdk/channels` | Teams, Discord, email           |
| `credentials`   | the host's own function                                                                                       | A product's own token store     |

`Store` and `Durable` are documented adapter interfaces and may change in a minor release before 1.0. Define a custom channel with `channel(...)` and use `handler(...)` to expose it through a Fetch route.

The store's conformance suite runs on `memoryStore()` and `postgres()` in `store.test.ts`.

> **Not built yet:** an `Embedder` interface and `voyage()`, the `@agentkit/sdk/connect` resolver ([connections.md](connections.md)), and exporting the store suite as `storeContract(myStore)` from `@agentkit/sdk/testing` for third-party stores.

## Plugins: add behaviour

```ts
import { agent, allow, block, createRuntime, plugin, type Tool } from "@agentkit/sdk";

declare const crmTools: Tool[];
declare function openDeals(workspace: string): string;
declare function audit(result: unknown): void;

export const crm = plugin({
    name: "crm",
    tools: crmTools,
    prompt: {
        system: () => "When a customer is named, look them up before answering.",
        turn: ({ workspace }) => `Open deals: ${openDeals(workspace)}`,
    },
    guardrails: {
        beforeTool: (call) =>
            call.name === "crm_delete" ? block("Deleting CRM records isn't allowed") : allow(),
    },
    beforeRun: (run) => (run.agent === "intern" ? block("Not for this agent") : allow()),
    on: {
        done: (event) => audit(event.result), // event is the `done` event
    },
});

const runtime = createRuntime({ plugins: [crm] }); // every agent
const sales = agent({
    name: "sales",
    instructions: "Help the sales team.",
    model: "smart",
    plugins: [crm],
}); // one agent
```

### Hooks

| Hook                     | When                                                                            | Returns                                               | Fails                                                                |
| ------------------------ | ------------------------------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------- |
| `tools`                  | Added to the agent's tools at startup                                           |                                                       | Startup fails on a bad name or schema                                |
| `beforeRun(run, scope)`  | Before a new run starts, with `{ id, agent }`                                   | `allow()` or `block(reason)`                          | Closed: the run ends as `stopped`, logged                            |
| `prompt.system(scope)`   | Building the system prompt                                                      | text or nothing                                       | Closed: the run fails, logged                                        |
| `prompt.turn(scope)`     | On each model call, added after the newest user turn                            | text or nothing                                       | Open: left out, logged                                               |
| `guardrails.beforeTool`  | Pipeline step 3                                                                 | `allow()`, `ask()`, `block(reason)`, `change(input)`  | Closed: the call asks, logged                                        |
| `guardrails.afterTool`   | After a tool returns, before the model sees it                                  | `allow()`, `ask()`, `block(reason)`, `change(output)` | Closed: a person reviews the output before the model sees it, logged |
| `guardrails.beforeReply` | Before a final reply or handoff note is sent; also covers what subagents stream | `allow()`, `ask()`, `block(reason)`, `change(text)`   | Closed: the reply is held for review, logged                         |
| `on[type]`               | Every event of that type; `on["*"]` for types with no handler of their own      | nothing                                               | Open: logged                                                         |

Every hook, `canRun` and `credentials` included, has one minute. Decision hooks get a third argument, `{ signal }`, which aborts when the run stops or the minute is up. A hook that runs out of time fails like one that throws, and a run that stops while a hook runs stops rather than waiting for it.

**Fails closed** means an error in the hook makes the outcome stricter. **Fails open** means the error is logged and the run carries on. Decisions fail closed; observers fail open. A decision hook that returns something other than a decision counts as an error. `createRuntime({ canRun })` fails closed the same way as `beforeRun`, and unlike `beforeRun` it's also checked when a run resumes.

`on` is keyed by event type, and each handler gets that event's type, so `on: { text: (e) => e.delta }` type-checks. Handlers run after the event is recorded and can't change it. Payloads are listed in [observability.md](observability.md#events-are-the-record). A runtime plugin's `on` hears every run, workflows included; an agent plugin's hears that agent's runs.

A `beforeReply` block ends the run as `stopped`. A `change` that isn't a non-empty string holds the reply for review.

> **Not built yet:** `setup(runtime)`, plugin `agents` and `workflows`, a `request(request, ctx)` hook to change what's sent to the model without storing it (for redaction or provider options), `learn(run)` to add memory operations after a run, and labelling `prompt` blocks with the plugin's name.

### Ordering and composition

- The agent's own `guardrails` hooks run first, then runtime plugins, then agent plugins, each in array order. A subagent's calls also go through every ancestor's guardrails and plugins.
- Decisions combine so the strictest wins: any `block` blocks, otherwise any `ask` asks.
- `change` results apply in order. A changed call goes back to validation (at most 3 rounds), and a `change` that returns the input the call already has counts as `allow`.
- `prompt.system` blocks are joined in order into a system prompt built once per run. `prompt.turn` blocks are joined in order after the newest user turn on each call.

### What plugins can't do

- Loosen policy. Nothing a plugin returns can turn a block or ask from an earlier step into a run.
- See another workspace. Every hook gets the run's own scope, and plugins get no store access.
- Edit stored history.

## Examples

> **Not built yet:** none of these ship today.

| Plugin                   | Package              | Would do                                                                                    |
| ------------------------ | -------------------- | ------------------------------------------------------------------------------------------- |
| `otel()`                 | `@agentkit/sdk/otel` | One span per run, model call and tool call, with workspace, user, agent and cost            |
| `redact({ patterns })`   | `@agentkit/sdk`      | Mask matches in model requests and in stored events                                         |
| `injectionGuard()`       | `@agentkit/sdk`      | A `guardrails.afterTool` that blocks tool output containing instructions aimed at the model |
| `rateLimit({ perUser })` | `@agentkit/sdk`      | A `beforeRun` hook using stored usage                                                       |

## Tests

Unit tests in `packages/sdk/src` cover each failure mode (a throwing check asks, a throwing `prompt.turn` is left out, `canRun` and `beforeRun` stop a run), reply filters on handoff notes and subagent text, and a plugin's `ask` holding when the agent allows the tool and observers throw.
