# Workflows

A workflow is work that isn't one agent's conversation: a nightly digest, triaging a ticket through several agents with a person in the middle, a multi-day follow-up. It's plain async code, not a graph builder.

## API

```ts
import { createRuntime, workflow } from "@agentkit/sdk";

export const triage = workflow({
    name: "triage",
    input: z.object({ ticketId: z.string() }),
    async run(ctx, { ticketId }) {
        const ticket = await ctx.step("load", () => zendesk.ticket(ticketId));
        // triager has output: z.object({ needsRefund: z.boolean(), reply: z.string() })
        const plan = await ctx.agent(triager, ticket.body);
        if (plan.needsRefund) {
            const ok = await ctx.approval("refund", { approvers: "finance", show: plan });
            if (!ok.approved) return { status: "declined" };
        }
        await ctx.sleep("1h");
        await ctx.tool(sendReply, { ticketId, text: plan.reply });
        return { status: "done" };
    },
});

const runtime = createRuntime({
    agents: [triager],
    workflows: [triage],
    store,
    durable,
    scope: { workspace, user },
});
const input = { ticketId: "88" };
await runtime.run(triage, input).result;
// Schedules need a durable driver.
await runtime.schedules.add(triage, { cron: "0 8 * * *", timezone: "America/Vancouver", input });
```

## The context

| Method                                                                     | Does                                                                                                                                                                                                                                                                 | On Temporal                                       |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `ctx.step(name, fn, { retry? })`                                           | Runs any I/O and records its result. A lost durable worker runs it again unless `retry: false`                                                                                                                                                                       | Inside the `execute` activity                     |
| `ctx.agent(agentOrName, task, { limits? })`                                | Runs an agent registered in `agents`, or one `loadAgent` returns by name, and returns its typed output (or reply text; `unknown` for a name). Each call has its own limits. Its waits become the workflow's waits. Throws `child_failed` if the agent doesn't finish | Inside the activity, checkpointed like a run      |
| `ctx.tool(tool, input)`                                                    | Calls a tool through the full pipeline. Throws `tool_failed` if it fails                                                                                                                                                                                             | Inside the activity, after the pipeline           |
| `ctx.approval(name, { approvers?, show })` / `ctx.ask(text, { choices? })` | Opens a wait. `approval` resolves to `{ approved }`, `ask` to the answer                                                                                                                                                                                             | A stored wait, as in [approvals.md](approvals.md) |
| `ctx.sleep(duration)` / `ctx.until(date)`                                  | Waits, for up to 10 years                                                                                                                                                                                                                                            | A Temporal timer                                  |
| `ctx.now()`                                                                | The current time, recorded so a replay sees the same value                                                                                                                                                                                                           |                                                   |
| `ctx.id()`                                                                 | A new id, stable across replays                                                                                                                                                                                                                                      |                                                   |
| `ctx.patched(id)`                                                          | Whether this run reached this point on code that has the patch                                                                                                                                                                                                       |                                                   |
| `ctx.continueAsNew(input)`                                                 | Starts the body again with `input` and an empty journal                                                                                                                                                                                                              |                                                   |
| `ctx.workspace`, `ctx.user`                                                | Who the workflow runs for (`user` is absent for a workspace run)                                                                                                                                                                                                     |                                                   |

Loops and branches are JavaScript.

## How a workflow runs

Each `ctx` call takes the next slot in the run's journal and records its result, or its error, there. When the run resumes after a wait or a sleep, or on another worker, the body runs again from the top and each call returns its recorded result instead of running again. So the body must make the same calls in the same order each time.

- **One call at a time.** Await each `ctx` call before starting the next. A call started while another is running, as `Promise.all` over `ctx` calls does, throws `invalid_config`, and the call already running isn't recorded. Not built yet: parallel steps. A replay would have to resolve calls in the order they finished live, which plain async code can't reproduce.
- **Failures are recorded.** A step that throws rejects with an `AgentkitError` with code `step_failed`, whose `cause` has the original error's name and message. `ctx.tool` and `ctx.agent` reject with `tool_failed` and `child_failed`. A workflow can catch these and retry or move on; on replay the same call rejects with the same error, so the journal stays in line.
- **Values are JSON.** Inputs and results go through JSON when they're recorded, in memory and in Postgres alike: a `Date` becomes an ISO string, and an object field that is `undefined` disappears. The body sees that JSON value on the live run too, so it behaves the same after a resume. A `BigInt`, function, symbol, `Map`, `Set`, non-finite number or NUL character in a value throws `invalid_input` before the call runs; in a step's result it throws `invalid_output`. The workflow's input is kept as JSON and validated again each time the body runs.
- **Time.** `ctx.now()` records the time in the journal, so it moves on after a sleep and stays the same on replay. Inside `ctx.step` use `Date.now()`: no `ctx` call can run inside a step.
- **Names are keys.** Each call is recorded under a key built from its name: `step.<name>`, `agent.<agent name>`, `tool.<tool name>`, `approval.<name>`, and `question.ask`, `sleep`, `until`, `now` and `patch.<id>` for the rest. The keys are stored with the run, so renaming a step, an agent or a tool that a workflow calls breaks the replay of runs in flight with `replay_mismatch`. Treat those names as part of the durable contract.
- **Changing a workflow.** A replay that meets a different call, or the same call with different input, fails with `replay_mismatch`. To change the steps of a workflow that has runs in flight, gate the change:

    ```ts
    if (ctx.patched("audit-log")) await ctx.step("audit", () => audit.record(ticketId));
    ```

    Runs that started on the new code take the new branch every time. A run that had already passed this point, or is resuming at a wait or sleep just after it, gets `false`.

- **Long loops.** The journal grows by one entry per call. A loop that runs for weeks should end each round with `ctx.continueAsNew(nextInput)`, which starts the body over with an empty journal in the same run. Ids from `ctx.id()` and tool call ids stay unique across rounds.

## The one rule

All I/O goes through `ctx`. A workflow body that calls `fetch` or reads the clock directly behaves differently on replay. Not built yet: a lint rule that flags this.

## Limits

`limits: { time }` on a workflow caps the time one segment spends working, between sleeps and waits. There is no limit by default. In-process sleeps don't count against it. Each `ctx.agent` call has its agent's own limits.

## Drivers

- **Temporal:** the body runs inside the `execute` activity and replays its journal on each wake. Sleeps are Temporal timers, so they survive restarts. See [durable.md](durable.md).
- **In-process:** the same function runs in the process that started it. Waits are stored and survive a restart. Sleeps live in memory, so a restart during a sleep, or during any step, ends the run as `failed` with code `interrupted` when a runtime next starts with the same store.

## Events and results

A workflow is a run like any other: it has events (nested events from its agents and tools), `run.result`, a status, and shows up in `runtime.on` and the playground. Its output goes through JSON like its steps.

## Tests

`packages/sdk/src/workflow.test.ts` runs on the memory and Postgres stores: caught failures before a wait, JSON values, recorded time, `continueAsNew`, `patched`, the `Promise.all` error, time limits, long sleeps and expiry, restart recovery, reconciling a lost step and schedules. `tests/e2e/sdk-durable.e2e.test.ts` runs workflows on real Temporal.
