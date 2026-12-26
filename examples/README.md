# Runnable examples

From the repository root, use Node 26 and pnpm 10.33.2. Run `pnpm install --frozen-lockfile` once. Then run `pnpm example minimal`. Substitute any name below. The runner builds the SDK before starting the example. To iterate after building, use `node examples/minimal.ts`.

Each program uses public imports and sample data. Model turns come from `scriptedModel`. The tools execute against local data and the channel examples stay offline. See [five assistant walkthroughs](../docs/assistant-runs.md) for the decisions behind the code.

| Name                                | What to observe                                                               |
| ----------------------------------- | ----------------------------------------------------------------------------- |
| [minimal](minimal.ts)               | A scoped hotel concierge answers “Checkout is at noon.”                       |
| [streaming](streaming.ts)           | Collect text deltas, check the saved result and cancel a waiting follow-up.   |
| [tools](tools.ts)                   | A typed lookup returns seven notebooks to the model.                          |
| [approvals](approvals.ts)           | Review a shipping update and repeat the approval without another send.        |
| [connections](connections.ts)       | Select a calendar, supply an account, then read availability.                 |
| [finance](finance.ts)               | The small credit succeeds. A different reviewer declines the larger credit.   |
| [memory](memory.ts)                 | Maya’s preferred seat stays private and can be deleted.                       |
| [shared-threads](shared-threads.ts) | Two people discuss one launch with attributed messages.                       |
| [subagents](subagents.ts)           | A travel planner consults a specialist and keeps ownership.                   |
| [handoffs](handoffs.ts)             | A specialist diagnoses the issue and an incident lead takes ownership.        |
| [workflows](workflows.ts)           | Restart a runtime mid-review and produce two tasks from one extraction.       |
| [plugins](plugins.ts)               | A retention policy blocks a customer deletion.                                |
| [slack](slack.ts)                   | Reject a bad signature and capture the valid reply at the Slack API boundary. |
| [webchat](webchat.ts)               | A headless React chat session sends two messages through the Fetch handler.   |

## Local services

Use Docker Compose and run `pnpm stack:up` before these programs. Each creates a random schema on the local test database and removes it on completion. The worker examples use a unique task queue. Keep `TEST_DATABASE_URL` unset outside the test harness.

| Name                      | Services                | What to observe                                                              |
| ------------------------- | ----------------------- | ---------------------------------------------------------------------------- |
| [postgres](postgres.ts)   | PostgreSQL              | A second store reads the saved order conversation.                           |
| [durable](durable.ts)     | PostgreSQL and Temporal | A worker executes a workflow, waits and saves the daily summary.             |
| [schedules](schedules.ts) | PostgreSQL and Temporal | A workspace triggers an hourly summary immediately and removes the schedule. |

Run `pnpm test:examples` to exercise all examples in isolated processes. Stop the services with `pnpm stack:down`.
