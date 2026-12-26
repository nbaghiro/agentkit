# Durable execution on Temporal

With `durable: temporal(...)`, runs survive restarts and deploys, waits can last days, and schedules fire on time. Without it, the in-process driver runs the same engine in the calling process (see [engine.md](engine.md) and "In-process" below).

## Setup

Run `pnpm stack:up` to start the repository services. Compose maps Temporal’s port 7233 to **9406** on the host. See the [durable example](../examples/durable.ts) for a complete worker and [schedules](../examples/schedules.ts) for a workspace job.

```ts
// agentkit.config.ts, imported by both the web process and the worker
export const store = postgres({ pool, schema: "orders_sdk" });
export const durable = temporal({
    address: "127.0.0.1:9406",
    namespace: "default",
    taskQueue: "orders",
});
export const runtime = createRuntime({ models, agents, workflows, store, durable });
```

```ts
// worker.ts
const host = await createWorker(runtime);
try {
    await host.worker.run();
} finally {
    await host.close();
    await durable.close();
}
```

The web process binds `runtime.for({ workspace, user })` per request and submits jobs. The worker executes them. Both import the same config and share one Postgres schema, so agents, tools and plugins are defined once. There is no `agentkit worker` command yet; call `createWorker` in your own process.

### Connection and worker options

`temporal()` takes:

- `address`, `namespace`, `taskQueue` (defaults `localhost:7233`, `default`, `agentkit`).
- `tls`, `apiKey` and `metadata` for Temporal Cloud or any cluster that needs TLS, an API key or extra headers. They apply to both the client and the worker connection.
- `connection` and `nativeConnection` to pass connections you made yourself. The SDK uses them as they are and leaves them open on `close()`.
- `worker`: `identity`, `shutdownGraceTime`, `maxConcurrentActivityTaskExecutions`, `maxConcurrentWorkflowTaskExecutions` and `maxCachedWorkflows`, passed to Temporal's `Worker.create`.
- `recoverEvery`: how often the worker looks for jobs that were saved but never submitted (default 30 seconds, see "Recovery").
- `dataConverter`: a Temporal data converter, such as one with a payload codec that encrypts, used by both the client and the worker. Payloads hold only the run's id, version and scope; the run itself is in the store.

## What runs where

All run data lives in the store. Temporal carries only ids and the scope.

| Temporal piece                                            | What it does                                                                                                                                                                                                  |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentkitRun` workflow, id `agentkit-run-<run>-<version>` | Calls the `execute` activity, which runs one segment of the run against its stored checkpoint, then sleeps until the segment's timer if it set one, and repeats                                               |
| `execute` activity                                        | Takes the run's job lock, loads the record, and drives the engine until the run finishes, waits on a person or sleeps. Checkpoints after each model and tool call, then sends what the run left in the outbox |
| `fail` activity                                           | Ends a run as `failed` when `execute` can't succeed, so it never reads as running forever                                                                                                                     |
| `agentkitExpire` workflow, id `agentkit-expire-<wait>`    | Starts at the wait's expiry time and expires it if it is still open                                                                                                                                           |
| `agentkitSchedule` workflow                               | Started by a Temporal Schedule; its `fire` activity starts the scheduled run                                                                                                                                  |

A wait ends the run's workflow. Answering it is a compare-and-set on the stored wait (`version` on the run record), so only one answer wins, and then a new `agentkitRun` starts with the next version as its id. A second answer from the asker or an eligible approver gets `{ status: "already", run, settled, by? }`; anyone else gets `wait_unavailable`. Answers are checked in the web process before anything is saved.

## What a lost worker repeats

The worker checkpoints the run after every model call and tool call, so a lost worker loses at most the call in flight. Temporal retries the `execute` activity on another worker, which resumes from the last checkpoint:

- A model call that was streaming when the worker died runs again and is paid for again.
- A read tool, or a tool with `retry: true`, runs again with the same `ctx.callId`. Providers should deduplicate on it.
- Any other tool is an unsafe write. The run stops as `failed` with code `unknown_outcome` and names the call, instead of risking a second write.
- A workflow `ctx.step` runs again, as Temporal does with activities. A step declared with `{ retry: false }` is treated like an unsafe write.

`client.runs.reconcile(id, resolution)` finishes a run stopped with `unknown_outcome` once you've checked the provider's receipt:

```ts
await client.runs.reconcile(runId, { output: receipt }); // it happened: continue with this result
await client.runs.reconcile(runId, { error: "Not sent" }); // it failed: the model or workflow sees the error
await client.runs.reconcile(runId, { retry: true }); // run it again, through its checks
```

It works on the person's own runs, or on the workspace's own runs through `runtime.workspace(id)`, and resolves to the run's result. Any other run gets `conflict`.

Use the provider's tool output for a successful reconciliation. The runtime validates it, applies `afterTool` and pauses for any required output approval. An agent sees the same projected and length-limited result as on a normal return. A workflow tool applies its schema when `ctx.tool` replays. The workflow can read the validated result. A plain `ctx.step` has no tool schema.

## Timeouts and retries

- `execute` heartbeats every 3 seconds with a 30 second heartbeat timeout, so a lost worker is noticed quickly. Its start-to-close timeout is the run's time limit plus 5 minutes (`limits.time`, 10 minutes for agents by default), or 30 days for a workflow with no limit.
- It retries up to 10 times with backoff from 1 second to 1 minute. Errors no retry can fix (`invalid_config`, `invalid_input`, `invalid_scope`, `unknown_target`, `replay_mismatch`) aren't retried.
- When `execute` gives up, the `fail` activity records the run as `failed`. Its `code` is the error's code when there was one, `internal` otherwise.
- Tools keep their own retries inside the activity: up to 4 attempts for reads and `retry: true` tools.

## Keeping history small

Each wake of `agentkitRun` adds an activity and a timer to Temporal's history. After 200 wakes, or when Temporal suggests it, the workflow continues as new with the same job, so a loop that sleeps for months keeps a short history.

The SDK's own journal for a workflow grows with each `ctx` call and is replayed on every wake. For a long loop, call `ctx.continueAsNew(input)`: the body starts over with that input and an empty journal, in the same run. See [workflows.md](workflows.md).

## Recovery

A runtime acts on a run it didn't start (resubmitting a job, expiring a wait, retrying a delivery, recovering after a restart) only when it can resolve that run's agent or workflow for the run's scope: registered in `agents` or `workflows`, or returned by `loadAgent`. Several apps can therefore share one store and one schema without touching each other's runs.

The run record is saved before its job reaches Temporal, and a wait is claimed before the resumed job is submitted. A crash or a Temporal outage between the two leaves a saved job with no workflow. Each saved job records the version it was submitted as. Every `recoverEvery`, the worker lists unfinished runs whose job was saved more than a minute ago, has no open wait and no timer, and submits that job again. The workflow id includes the version, so a job that already ran or is running isn't started twice.

`client.runs.recover(id)` still submits one unfinished run by hand. It submits the version the run was last queued at, so on a run whose workflow is still going it joins that workflow rather than starting a second one.

### Deliveries

With `createRuntime({ deliver })`, a top-level run's reply, or the wait it stops on, is written to the store's outbox in the same save as the run's last event, then sent by the worker that ran the segment. A send that throws stays in the outbox and is tried again once due (after 30 seconds, doubling up to an hour, 10 tries in all) when Temporal retries the job, on each recovery pass of a worker, and by each runtime's 30 second sweep. Deliveries are at least once; dedupe on `item.id` (see [interface.md](interface.md#deliver)).

## Deploys and versioning

Workflow bodies run inside the `execute` activity, replaying their journal, so they are ordinary Node code and can import anything. Changing a workflow's steps can break runs in flight: a replay that meets a different step fails with `replay_mismatch` and the step's name.

The journal stores each call under a key built from its name: `step.<name>`, `agent.<agent name>`, `tool.<tool name>`, `approval.<name>`. Renaming a step, agent or tool changes the key, so an in-flight workflow that replays after the rename fails with `replay_mismatch`. The runtime checks the interrupted operation as well as completed entries. It compares the name, index, input and ID counter before resuming work. Treat those names as part of the durable contract. Gate a change with `ctx.patched(id)`, which is true for runs that reach that point on the new code and false for runs that got there before it (see [workflows.md](workflows.md)). Removing a step needs the same gate until old runs finish.

The Temporal workflows themselves (`temporal-workflow.ts`) are small and change only with SDK releases. An SDK upgrade that changes them says so in its notes; drain the task queue or use Temporal's worker versioning for that upgrade. The repository's durable test replays a recorded history against the current workflow code.

## Streaming

Temporal doesn't stream. The worker saves events with each checkpoint, and the process that started the run follows them through the store: Postgres `LISTEN/NOTIFY` on one shared connection, with a re-read every 5 seconds in case a notice is missed. Durable runs therefore show text once per model call, not token by token. Token streaming from a worker in another process is not built yet.

## Schedules

`client.schedules.add(target, options)` saves a schedule row and creates a Temporal Schedule. The schedule keeps the creating client's scope, and each fire restores it and checks permissions again.

- Choose one of `every` (a duration), `cron` or `at` (a future `Date`). `timezone` takes an IANA name such as `"America/Vancouver"` for `cron`; Temporal applies daylight saving changes. Without it, cron runs in UTC.
- `overlap: "skip"` (default) drops a fire while the last run is still going or waiting on a person. `"buffer"` keeps one fire until the last run's workflow ends; Temporal doesn't track runs that wait on a person once their workflow has ended.
- `catchup` (default `"1h"`): a fire missed while workers were down runs once they're back, if it is within this window.
- An `at` schedule fires once. Its row and Temporal schedule are removed once the run exists.
- `list`, `pause`, `resume`, `delete` and `runNow`. `runNow` on a paused schedule throws `conflict`; resume it first. `delete` succeeds when the Temporal schedule is already gone, so a retried delete cleans up the row.
- Each fire gets a run id from Temporal's `uuid4()`, which is stable when the workflow replays, and a retried fire continues that run instead of starting another.

Not built yet: schedules without a durable driver. `schedules.add` throws `unavailable` in-process.

## In-process

Without `durable`, runs execute in the process that started them, with the same engine and journal. Waits are stored, and expiry timers are re-armed in pieces, so a wait can last longer than Node's timer limit of about 24.8 days.

With a persistent store, each in-process runtime marks the runs it executes and writes a heartbeat every 20 seconds while it has any. When a runtime starts with a store, and every 30 seconds after, it looks at runs whose runtime has stopped (no heartbeat for a minute, closed, or the same `instance` started again) and that it can resolve, as in "Recovery" above. A run cut off mid-segment ends as `failed` with code `interrupted`. A run waiting on a person is adopted with a versioned save, so exactly one live runtime holds its expiry timer, and an overdue wait expires at once. Then the runtime retries what is left in the outbox. In-process sleeps live in memory, so a run cut off during one also ends as `interrupted`.

## The `Durable` interface

`Durable` is exported from `@agentkit/sdk` as a documented adapter interface for other durable drivers, with `Dispatch`, `Job` and `Schedule`. It may change in a minor release before 1.0. `temporal()` implements it.

```ts
interface Durable {
    bind(runtime: object, dispatch: Dispatch): void; // called once by createRuntime
    expire(scope: Actor, wait: { id: string; expires: string }): Promise<void>;
    submit(job: Job, signal: AbortSignal): Promise<void>;
    resume(job: Job): Promise<void>; // start unless it already ran or is running
    schedule(
        scope: Actor,
        s: Schedule,
        operation: "create" | "pause" | "resume" | "delete" | "runNow",
    ): Promise<void>;
}
type Job = { scope: Actor; id: RunId; version: number; timeout?: number };
```

`Dispatch` holds the callbacks a worker uses: `run(job, signal)` executes one segment and returns the time to wake for a timer, if any; `fail(job, message, code?)` ends a run whose job kept failing; `recover(resume)` passes each saved job no worker picked up to `resume`, then retries the outbox; `expire(scope, id)` and `fire(scope, schedule, id, signal)` handle expiry and schedule fires.

## Tests

- `packages/sdk/src/workflow.test.ts` runs the journal on the memory and Postgres stores, and the durable entry points through a fake driver: lost workers, reconcile, resubmitting a saved job, a job that keeps failing, and restart recovery.
- `tests/e2e/sdk-durable.e2e.test.ts` runs against real Temporal and Postgres: a worker killed during a call, a safe retry with the same key, an unsafe write stopped and reconciled, expiry, cancellation, schedules with a time zone, a timer, a job that can't run, and a history replay.
