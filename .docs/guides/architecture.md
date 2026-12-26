# Architecture

The host authenticates a person, registers agents and supplies the tools that touch its data. The SDK owns the run loop, permissions, wait records and event history. Start with [order 42](../../examples/assistants/approvals.ts) to see those responsibilities in one request.

```mermaid
flowchart TB
    App[Application] -->|workspace and user| Client[Scoped client]
    Channel[Channel handler] -->|identify| Client
    Client -->|run, approve, decline, answer| Runtime
    Runtime --> Local[In-process execution]
    Runtime --> Temporal[Temporal worker activity]
    Local --> Driver
    Temporal --> Driver
    subgraph Loop[One run segment]
        Driver[Command execution] -->|completed operation| Engine[Pure engine step]
        Engine -->|next command| Driver
    end
    Driver <-->|request and response| Model[Model adapter]
    Driver --> Policy[Validate and check policy]
    Policy -->|allowed| Tool[Host tool]
    Tool --> Driver
    Policy -->|needs input| Wait[Open wait]
    Wait --> Store
    Driver <-->|checkpoint| Store[Memory or PostgreSQL]
    Store -->|saved events| Client
    Store -->|outbox| Delivery[Delivery worker]
    Delivery --> Channel
```

## Follow a send

1. Bind `runtime.for({ workspace, user })` from an authenticated session. The client inherits that scope for runs, approvals, usage and reads. A thread groups messages. A run records one request and every continuation.
2. Start `client.run(orders, text, { thread })`. Save `run.id`. The runtime resolves the registered agent, checks access and assembles allowed context.
3. The [engine](engine.md) requests a model call. The adapter returns a proposed order lookup. The runtime checks the schema, permissions and guardrails before invoking the host tool. The model sees the projected result.
4. The model proposes a send. The policy requires review. The store saves the draft, wait and run state. The current `run.result` resolves to `waiting`. No worker needs to hold a connection open while the reviewer reads the draft.
5. The reviewer answers using their own client. The store accepts one decision. Execution continues under the original actor. The tool gets a stable call ID for downstream deduplication.
6. Read the final result with the requesting client. A delegated reviewer may receive only the decision. A channel delivery can retry after a crash, so a custom sender must deduplicate on the delivery ID.

## Choose where state and work live

| Setup                   | Survives a process restart                                                                    | What runs the next segment                    |
| ----------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Default memory store    | No                                                                                            | Current Node process                          |
| PostgreSQL              | Records and pending waits persist. Interrupted in-process work can end with `interrupted`.    | A runtime with the same store and definitions |
| PostgreSQL and Temporal | Checkpoints, waits, timers and durable jobs persist. Uncertain writes require reconciliation. | A worker listening on the same task queue     |

The engine runs inside a Node activity for durable work. The Temporal workflow coordinates execution. A host-defined [workflow](../workflows.md) journals named operations to replay earlier results. Keep step names stable across deployments.

Read [storage](../operations/storage.md) for transaction boundaries, [durable execution](../operations/durable.md) for worker behavior and [deployment](../operations/deployment.md) for the rollout sequence.
