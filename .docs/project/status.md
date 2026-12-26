# Release status

**0.1.0-rc.1 is a developer preview.** Use the [SDK guide](../../sdk/README.md) for the public API, the [installation guide](../getting-started.md) to try the build and the [roadmap](roadmap.md) for future work. The package is distributed as a tarball.

See [core capabilities](../README.md), [public signatures](../interface.md) and [working examples](../../examples/README.md).

`Store` and `Durable` are exported, with their record types, as adapter interfaces for custom stores and durable drivers. They may change in a minor release before 1.0. The runtime checks every record it reads from a store and every value it writes as strict JSON, and fails with `invalid_record` otherwise.

## Preview boundaries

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
- Without a durable driver, runs of a stopped runtime are recovered only when a runtime starts with the same store: a run cut off mid-segment ends as `failed` with `interrupted`, and a run waiting on a person is adopted. Apps sharing a store should use distinct `app` names and Temporal task queues. Run access, approvals, grants and schedules follow the app. Threads, memory and erasure span the workspace across apps. See [deployment boundaries](../../sdk/README.md#deployment-boundaries) before upgrading.
- Schedule metadata and the Temporal schedule are separate writes; a retried `delete` succeeds when the Temporal schedule is already gone.
- Erasure removes attributed shared turns and wait answers from other users' runs. Exact matches are scoped to the shared turns and recalled memories in each run. Rewritten text, external copies and backups require separate handling. Run records are kept until the person is erased.
- The channel host must authenticate the speaker, apply request limits and route private approval details appropriately. Protect event logs and keep `tracePrompts` to isolated test data.
- Durations are one whole number and one unit (`ms`, `s`, `m`, `h`, `d`). Time zones apply to cron schedules only.

## Storage and runtime isolation

Use one product-owned store per independent product. Leave `app` unset in the common case. A product with several runtime deployments sharing identity, history and account deletion can use `app` to direct execution and recovery. The SDK uses it in [runtime recovery](../../sdk/src/runtime.ts), [delivery](../../sdk/src/channels/delivery.ts), [schedules](../../sdk/src/workflows/schedules.ts) and [PostgreSQL queries](../../sdk/src/storage/postgres.ts). Changing it mid-deployment can strand work.

The [consumer tests](../../tests/e2e/sdk.e2e.test.ts) run three controls against real PostgreSQL.

| Configuration                                                                 | Observed behavior                                                                                               |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Same pool, two schemas, identical workspace, user, agent and thread, no `app` | Neither product sees the other's runs, messages or memory. Erasing the first leaves the second intact.          |
| One schema, two `app` values and the same user                                | Run access is filtered. Both can see the same thread and memory. Erasure removes the person's data across both. |
| Same schema, different `app` values, identically named tools                  | An approval and grant in one cannot authorize a post in the other.                                              |

The standalone SDK has no dependency on another workspace package. The [import boundary test](../../tests/repo/workspace-boundaries.test.ts) checks source imports. The [packed consumer](../../tests/sdk-consumer/postgres.ts) installs the built SDK in an empty project and uses the optional PostgreSQL peer supplied by the host. A new process reads the approved return and persisted run without making another model request. The database starts empty and has only the product returns table in `public` after SDK migration.

## Verification

Run `pnpm verify` from a checkout with [Docker and Chromium](../../README.md#development). The [testing guide](testing.md) explains the coverage, local services and opt-in provider checks.

## Recovery checks

| Failure                                         | Required outcome                                                                                          | Regression coverage                                                                                                       |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Erase an unrelated user during invoice approval | Preserve the private invoice, journal and event data. Remove attributed shared text and reviewer answers. | [Events](../../tests/unit/core/events.test.ts)                                                                            |
| Lose a worker after a payment or post           | Validate and screen the receipt, respect output approval, project the result and avoid another write.     | [Workflow](../../tests/unit/workflows/workflow.test.ts) and [worker replacement](../../tests/e2e/sdk-durable.e2e.test.ts) |
| Block the only renewal connection               | Expire the old holder, limit pending renewals and reject stale transaction commits.                       | [Postgres store](../../tests/unit/storage/store.test.ts)                                                                  |
| Deploy a renamed step during recovery           | Fail with `replay_mismatch` before the replacement step executes.                                         | [Workflow](../../tests/unit/workflows/workflow.test.ts)                                                                   |
| Lose a worker after committing a post           | Recover a retryable write once and flag an uncertain write for review.                                    | [Worker recovery](../../tests/e2e/sdk-durable.e2e.test.ts)                                                                |
| Lose a schedule reference                       | Repair the reference on replay and keep one open approval.                                                | [Workflow](../../tests/unit/workflows/workflow.test.ts)                                                                   |
| Request a fractional instant                    | Round forward across the UTC boundary to the next whole second.                                           | [Temporal](../../tests/e2e/sdk-durable.e2e.test.ts)                                                                       |
