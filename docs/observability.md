# Observability and evals

## Events are the record

Every run's events are stored with `seq`, in the store's event log rather than in the run record, and they're the source for the playground, logs and traces. The result itself is stored on the run. The payloads below are `EventData` in `store.ts`; they're part of the persisted format for 0.1.0.

| Event              | Fields (besides `type`, `run`, `seq`, `at`, `agent`, `parent?`)                                                      |
| ------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `start`            | `model` (`"workflow"` for a workflow)                                                                                |
| `text`, `thinking` | `delta`                                                                                                              |
| `call`             | `callId`, `name`, `input`                                                                                            |
| `progress`         | `callId`, `data`                                                                                                     |
| `result`           | `callId`, `output`, `error: boolean`, `ms` (how long the tool ran; 0 when it didn't run)                             |
| `check`            | `stage` (`beforeTool`, `afterTool` or `beforeReply`), `name`, `decision` (`allow`, `ask` or `block`), `reason?`      |
| `wait`             | `wait`                                                                                                               |
| `handoff`          | `to`, `note`                                                                                                         |
| `step`             | `model`, `stop`, `usage { input, output, cacheRead?, cacheWrite? }`, `cost`, `ms`                                    |
| `error`            | `code`, `message`, `willRetry?: true` (drop text and thinking streamed since the last `step`; the call starts again) |
| `memory`           | `action` (`add` or `delete`), `id`                                                                                   |
| `prompt`           | `system`, `messages`, `tools` (tool names), only with `tracePrompts`                                                 |
| `done`             | `result`                                                                                                             |

There are three ways to read them:

- **`client.on(type, fn)`** on a person's client hears that person's runs in this process as they happen, including each text delta, and returns a function that stops listening. `type` is an event type or `"*"`, and the event is narrowed by type, so `client.on("text", (e) => e.delta)` type-checks. A plugin's `on` handlers hear every run its runtime executes (see [plugins.md](plugins.md)). A listener that throws is logged and doesn't affect the run.
- **A run's iterator** (`for await (const event of run)`) yields the run's events. For an in-process run that's every live delta. For a durable run it's the stored events as each checkpoint is saved, so text arrives a stored event at a time.
- **Stored events**: `client.runs.events(id, { after, limit })` reads up to 1000 stored events after `after`; `client.runs.follow(id, { after, signal })` reads them and then waits for more until the run is done or waits on a person. Both enforce scope, including on reconnect. Storage merges a row of text or thinking deltas into one event, and each live delta carries that event's `seq` (see [storage.md](storage.md#events)).

What a run record holds: the model's transcript verbatim (its own text and tool inputs), each tool result as the model saw it after `toModel`, `call` events with the input the checks let through, and `progress` events only for tools no `afterTool` hook checks. Text and thinking deltas are left out while a reply filter applies. With `tracePrompts`, every model request is stored in full, including memories and other people's messages in shared threads. The workspace client reads events only for the workspace's own runs; for a person's runs it sees metadata, without the result.

> **Not built yet:** live token streaming for durable runs to a process other than the worker, and `on` listeners on the workspace client.

## Logs

`createRuntime({ logger })` takes `{ warn(data, message), error(data, message) }`, the argument order pino uses and `console` accepts. It receives what the SDK handles without throwing: model retries and fallbacks, tool failures and timeouts, tool output that fails its schema, tools that finish after being stopped, hooks that threw or returned no decision, `credentials` failures, delivery failures, failed runs and listeners that threw. The raw error is under `err`, so pino serializes it. A logger that throws is ignored. Without a logger nothing is written.

> **Not built yet:** a default logger and redaction of secret fields. Run results and events never carry messages from errors the SDK doesn't own, only their class name.

## Usage and cost

Each `step` event carries tokens and dollars, and each run keeps the sum. `client.usage({ agent, from, to })` adds up the runs created in that window, for the person's runs on a person's client and for the whole workspace on the workspace client. It returns `Spend`, the token counts plus `cost`. On Postgres the sum is computed in the database. Omit the filter for every run.

## Tracing and evaluations

Use the stored events and a host logger. OpenTelemetry and an evaluation framework are [planned](../ROADMAP.md).
