# Release status

**0.1.0-rc.1 is a developer preview.** Use the [SDK guide](../packages/sdk/README.md) for the public API, the [installation guide](getting-started.md) to try the build and the [roadmap](../ROADMAP.md) for future work. The package is distributed as a tarball.

## Available in this preview

| Area                 | What works                                                                                                                                                                                                                                                                                                                                         |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime and scope    | `createRuntime`, a person's client from `runtime.for({ workspace, user })`, the workspace client from `runtime.workspace(id)`, and a fixed-scope client. `Scope` is a `UserScope` or a `WorkspaceScope`. Worker-side `canRun` checks, run listing and filtering, usage, export and erasure. Every thrown error is an `AgentkitError` with a `code` |
| Agents               | Registered agents, and agents from host data through `loadAgent`, checked like registered ones and cached for 5 seconds per workspace, user and name. Typed `output` schemas with one retry. Subagents as `ask_<name>` tools, handoffs to agents and people, limits on steps, dollars and time. `Result` is a union by `status`                    |
| Tools and guardrails | Standard Schema tools with effects, timeouts, retries, credentials and `toModel`. Guardrail levels, rules with `askAbove` and `approvers`, company `policy`, the `beforeTool`, `afterTool` and `beforeReply` hooks, plugins, and grants for exact input. Progress events are capped per call                                                       |
| Waits                | Approvals (including output and reply review), questions through the exported `askUser` tool (`ask_user`), and connection waits. Waits expire. A second answer to a settled wait returns `{ status: "already" }` to the asker or an eligible approver                                                                                              |
| Threads              | Private and shared threads, attributed messages, participants, backfill with delivery ids, paging, search, and turns serialized across runtimes on PostgreSQL                                                                                                                                                                                      |
| Memory               | Thread history, and personal, workspace and agent memories with keyword and importance recall, optional model tools, updates and deletion. Personal recall stays out of shared threads                                                                                                                                                             |
| Workflows            | `ctx.agent`, `ctx.step`, `ctx.tool`, `ctx.approval`, `ctx.ask`, `ctx.sleep`, `ctx.until`, `ctx.now`, `ctx.patched` and `ctx.continueAsNew`, with a journal that replays on both drivers                                                                                                                                                            |
| Schedules            | `every`, `cron` with an IANA time zone, and one-time `at`, with overlap and catch-up settings. Schedules need a durable driver                                                                                                                                                                                                                     |
| Delivery             | The runtime writes outgoing items alongside the run events. Registered channels handle their own threads. `deliver` handles other destinations. Ordinary delivery failures stop after ten attempts.                                                                                                                                                |
| Postgres store       | `postgres({ pool, schema })` with numbered migrations, separate rows for events, waits, messages, memories and the outbox, and live events through `LISTEN/NOTIFY`                                                                                                                                                                                 |
| Temporal driver      | `temporal()` and `createWorker()`: checkpointed segments, heartbeats, expiry and workflow timers, cancellation, resubmission of jobs that never reached Temporal, reconciliation after an uncertain write, and continue-as-new                                                                                                                     |
| Channels             | `@agentkit/sdk/channels`: web chat routes with SSE and replay, signed Slack and Linq webhooks with receipts, Slack buttons, Linq opt-out and YES/NO answers, `place` and `optedOut`. Slack and Linq send replies and support inbound files. `@agentkit/sdk/react` provides a chat session, hook and UI components.                                 |
| Playground           | `@agentkit/sdk/playground`: a loopback order demo with two speakers, wait cards and a run trace that includes prompts                                                                                                                                                                                                                              |
| Testing helpers      | `@agentkit/sdk/testing`: `scriptedModel`, `toolCall`, `providerContract` and `channelContract`                                                                                                                                                                                                                                                     |
| Packaging            | ESM only, declarations, `engines.node >= 24`, optional peers for each adapter, and a packed tarball checked by an offline install. See [release.md](release.md)                                                                                                                                                                                    |

`Store` and `Durable` are exported, with their record types, as adapter interfaces for custom stores and durable drivers. They may change in a minor release before 1.0. The runtime checks every record it reads from a store and every value it writes as strict JSON, and fails with `invalid_record` otherwise.

## Not built yet

- OAuth connection flows and tool packs. A connection wait opens, but the host saves the account and answers the wait itself.
- MCP, OpenTelemetry, and the `/voyage`, `/connect`, `/mcp` and `/otel` subpaths.
- Memory learning by the model, embeddings, retirement history and summary regeneration.
- The `agentkit` CLI, `agentkit dev` and a worker command.
- Test `scenario` and `evaluate` helpers, and an exported store contract suite.
- Parallel tool calls: calls in one turn run one at a time.
- An in-process schedule driver: without a durable driver, `schedules.add` throws `unavailable`.
- Token-by-token streaming for durable runs.
- Plugin `learn` and `setup`, and a `log` on the tool context.
- Retention of run records and events, provider-native compaction and additional model adapters.
- The playground's config loading, memory, schedule, flow, tool and settings screens, and saving a session as a test.

## Known limits

- The in-memory store is for one process. Use the Postgres store for anything that must survive a restart or run across processes.
- A run's state and journal are one JSON document, rewritten at each checkpoint. Long runs with large histories rewrite more on every step.
- Durable runs show text once per model call, because events reach the caller from committed checkpoints.
- Workflow journal keys are `step.<name>`, `agent.<agent name>` and `tool.<tool name>`, and they're persisted. Renaming one that an in-flight workflow has recorded makes its replay fail with `replay_mismatch`.
- A crash after dispatch can leave an outcome unknown. Retryable tools must honour the stable call ID. Unsafe writes and `retry: false` steps stop with `unknown_outcome` until `client.runs.reconcile(id, ...)` is called.
- Deliveries are at least once. The host deduplicates on the item `id`, and checks `optedOut` itself before sending to a Linq user.
- Without a durable driver, runs of a stopped runtime are recovered only when a runtime starts with the same store: a run cut off mid-segment ends as `failed` with `interrupted`, and a run waiting on a person is adopted. Apps sharing a store should use distinct `app` names and Temporal task queues. Run access, approvals, grants and schedules follow the app. Threads, memory and erasure span the workspace across apps. See [deployment boundaries](../packages/sdk/README.md#deployment-boundaries) before upgrading.
- Schedule metadata and the Temporal schedule are separate writes; a retried `delete` succeeds when the Temporal schedule is already gone.
- Erasure removes attributed shared turns and wait answers from other users' runs. Exact matches are scoped to the shared turns and recalled memories in each run. Rewritten text, external copies and backups require separate handling. Run records are kept until the person is erased.
- The channel host must authenticate the speaker, apply request limits and route private approval details appropriately. Protect event logs and keep `tracePrompts` to isolated test data.
- Durations are one whole number and one unit (`ms`, `s`, `m`, `h`, `d`). Time zones apply to cron schedules only.

## Storage and runtime isolation

Use one product-owned store per independent product. Leave `app` unset in the common case. A product with several runtime deployments sharing identity, history and account deletion can use `app` to direct execution and recovery. The SDK uses it in [runtime recovery](../packages/sdk/src/runtime.ts), [delivery](../packages/sdk/src/delivery.ts), [schedules](../packages/sdk/src/schedules.ts) and [PostgreSQL queries](../packages/sdk/src/postgres.ts). Changing it mid-deployment can strand work.

The [consumer tests](../tests/e2e/sdk.e2e.test.ts) run three controls against real PostgreSQL.

| Configuration                                                                 | Observed behavior                                                                                               |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Same pool, two schemas, identical workspace, user, agent and thread, no `app` | Neither product sees the other's runs, messages or memory. Erasing the first leaves the second intact.          |
| One schema, two `app` values and the same user                                | Run access is filtered. Both can see the same thread and memory. Erasure removes the person's data across both. |
| Same schema, different `app` values, identically named tools                  | An approval and grant in one cannot authorize a post in the other.                                              |

The standalone SDK has no dependency on another workspace package. The [import boundary test](../tests/repo/workspace-boundaries.test.ts) checks source imports. The [packed consumer](../tests/sdk-consumer/postgres.ts) installs the built SDK in an empty project and uses the optional PostgreSQL peer supplied by the host. A new process reads the approved return and persisted run without making another model request. The database starts empty and has only the product returns table in `public` after SDK migration.

## Verification

With Docker and Chromium available, `pnpm verify` starts the local stack and runs formatting, lint, type checks, repository checks and the [SDK suites](testing.md). It then installs the packed SDK in a fresh consumer project and checks recovery against PostgreSQL. See [local setup](../README.md#development).

| Evidence                                                                                                                                      | What it exercises                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Stores](../packages/sdk/src/store.test.ts), [events](../packages/sdk/src/events.test.ts) and [scoped data](../packages/sdk/src/data.test.ts) | One contract suite on both stores, migrations and the old-layout upgrade, two PostgreSQL pools, the lock queue and timeouts, live events across pools, competing claims, privacy, revoked access, grant scope, delegated waits, handoffs, deletion and redaction |
| [Loading and delivery](../packages/sdk/src/loading.test.ts)                                                                                   | `loadAgent` per scope, its checks and cache, resumes in a runtime that never saw the object, workflows and schedules by name, ownership when adopting runs, progress caps, store record checks, and second answers                                               |
| [Model API tests](../tests/e2e/sdk-models.e2e.test.ts)                                                                                        | Seven adapters, four protocols, request validation, stream cancellation, wire fixtures and negative controls. See the [test matrix](testing.md#end-to-end-harness).                                                                                              |
| [Order flow](../tests/e2e/sdk.e2e.test.ts)                                                                                                    | The official Anthropic client against a local scripted HTTP stream, real PostgreSQL, two runtimes racing on one wait, decline, and workflow replay after a restart                                                                                               |
| [Durable execution](../tests/e2e/sdk-durable.e2e.test.ts)                                                                                     | Real Temporal and PostgreSQL, wait expiry, a scoped schedule, a worker process killed mid-run with a safe retry on the same key and an uncertain write stopped, and a job that can't run ending as failed                                                        |
| [Channels](../packages/sdk/src/channels.test.ts) and [browser](../tests/e2e/sdk-playground.e2e.test.ts)                                       | Locally signed Slack and Linq requests, receipts and retries, delivery through `deliver`, live SSE and replay, Chromium approval, trace inspection and speaker isolation                                                                                         |

## Recovery checks

| Failure                                         | Required outcome                                                                                          | Regression coverage                                                                                             |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Erase an unrelated user during invoice approval | Preserve the private invoice, journal and event data. Remove attributed shared text and reviewer answers. | [Events](../packages/sdk/src/events.test.ts)                                                                    |
| Lose a worker after a payment or post           | Validate and screen the receipt, respect output approval, project the result and avoid another write.     | [Workflow](../packages/sdk/src/workflow.test.ts) and [worker replacement](../tests/e2e/sdk-durable.e2e.test.ts) |
| Block the only renewal connection               | Expire the old holder, limit pending renewals and reject stale transaction commits.                       | [Postgres store](../packages/sdk/src/store.test.ts)                                                             |
| Deploy a renamed step during recovery           | Fail with `replay_mismatch` before the replacement step executes.                                         | [Workflow](../packages/sdk/src/workflow.test.ts)                                                                |
| Lose a worker after committing a post           | Recover a retryable write once and flag an uncertain write for review.                                    | [Worker recovery](../tests/e2e/sdk-durable.e2e.test.ts)                                                         |
| Lose a schedule reference                       | Repair the reference on replay and keep one open approval.                                                | [Workflow](../packages/sdk/src/workflow.test.ts)                                                                |
| Request a fractional instant                    | Round forward across the UTC boundary to the next whole second.                                           | [Temporal](../tests/e2e/sdk-durable.e2e.test.ts)                                                                |
