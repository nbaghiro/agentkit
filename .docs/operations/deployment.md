# Deploying the preview

Use the [local stack](../../compose.yaml) for development. Your application supplies the database, identity provider, secrets, workers and monitoring in a deployment.

## 1. Choose isolation and migrate

Pass your application's PostgreSQL pool to the adapter. The default schema is `agentkit`. Use independent schemas and database privileges for independent products. An optional `app` value routes work inside a shared store. Threads, memory, consent and erasure can cross app names there.

Install `pg` and its TypeScript declarations. The following fragment assumes a deployment pool with permission to create and modify the chosen schema.

```ts
import { postgres } from "@agentkit/sdk/postgres";

const store = postgres({ pool, schema: "orders_sdk", migrate: false });
await store.migrate();
```

Run the explicit migration during deployment. Construct serving stores with the same schema and `migrate: false` to check compatibility on first use. A conflicting table rolls back the initial transaction. Keep backups and rehearse restore on a copy. Unversioned preview tables require a fresh schema. See [storage](storage.md).

## 2. Register the same definitions everywhere

Keep agent, tool, workflow and step names stable. Use `ctx.patched()` for replay-sensitive workflow changes. Drain pending reviews before removing tools. Keep the app name and task queue stable across web processes and their workers. Give each independently routed application its own queue.

Use the [worker example](../../examples/durable/durable.ts) to check configuration, then [exercise a schedule](../../examples/durable/schedules.ts). For long-running workers use `host.worker.run()` and implement graceful shutdown. Use an authenticated service endpoint and TLS for remote Temporal connections. The Compose addresses are loopback only.

## 3. Recover safely

| Situation                                    | Action                                                                                                                                                                            |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A client disconnects                         | Reopen the stored events after the last sequence through the scoped client.                                                                                                       |
| An approval is still open                    | Fetch the saved wait and let an eligible reviewer answer it.                                                                                                                      |
| A durable job was stored but missed dispatch | Inspect the run and use `client.runs.recover(id)` when appropriate.                                                                                                               |
| A write ended with `unknown_outcome`         | Match its operation ID to the downstream receipt. Reconcile with the original output or a confirmed error. Retry only when the provider confirms the operation is safe to repeat. |
| The deployment introduces `replay_mismatch`  | Restore the compatible definitions and inspect the journal before attempting a new rollout.                                                                                       |

Use `ctx.callId` to deduplicate tool writes and the delivery ID for custom senders. An external side effect can commit before a process dies. The SDK cannot guarantee a single external write by itself.

## 4. Operate and shut down

Monitor failed runs, unresolved waits, repeated delivery failures, provider latency and usage. Configure a logger with redaction. A durable worker emits text at committed checkpoints. Set client timeout expectations accordingly.

On shutdown stop accepting requests, drain the worker, await its run promise and close the worker host. Call `runtime.close({ wait: "30s" })` to give in-process work time to finish. Close owned driver and store connections and end the host pool last. Coordinate shared resources across runtime instances.

Before accepting traffic, test isolation, a restart during approval, a duplicate decision, lost receipts and rollback using your own providers. Read [security](security.md), [known limits](../project/status.md#known-limits) and [the recovery tests](../project/status.md#recovery-checks).
