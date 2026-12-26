# Agents

Use an agent when a model should decide which tool to request next. Use a [workflow](workflows.md) when your application must enforce the order of the steps.

## Define the work

The [inventory assistant](../examples/basics/tools.ts) has one read tool. Its input schema accepts a SKU. The tool obtains the workspace from its execution context. The returned count becomes input to the next model call. The example checks the second request so a convincing final sentence alone cannot pass the test.

| Field          | Decision                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------ |
| `name`         | Choose a stable identifier used by runs, resumes and handoffs.                             |
| `instructions` | Specify the task, permitted sources and how to handle missing information.                 |
| `model`        | Supply a provider, catalog ID, configured role or ordered fallback list.                   |
| `tools`        | Register only operations the agent needs. Validate inputs and enforce access in host code. |
| `guardrails`   | Set review rules for sensitive effects and choose eligible reviewers.                      |
| `output`       | Validate a structured result when downstream code consumes it.                             |
| `memory`       | Enable recall explicitly. Check which audience may see each fact.                          |

## Bind once

Use [minimal.ts](../examples/basics/minimal.ts) for a server initialized once with a new client per authenticated request. For a script dedicated to one user, supply `scope` in `createRuntime` as in [tools.ts](../examples/basics/tools.ts). A workspace client can manage schedules and inspect workspace data. It cannot start a user run.

Use `thread` to continue a conversation and `context` to pass application data for this run. Neither grants access. Store the returned run ID with the host request.

## Handle results

- `done` carries text and, when available, validated output. Check for a handoff before assuming there is output.
- `waiting` exposes saved waits. Present the actual stored request and use [the appropriate answer method](approvals.md).
- `failed`, `limit` and `stopped` require a decision by your application. Inspect the code and any external receipt before retrying.

A dynamic `loadAgent(name, scope)` must enforce access to host configuration. Keep the definitions needed to resume previous runs available in every worker. See [dynamic loading](interface.md#loadagent) and the [model guide](models.md).

## Delegation and handoffs

Run `pnpm example subagents` and `pnpm example handoffs`. Both programs use the public runtime. Their key difference is who handles the next message.

| Operation                       | Current turn                                                                     | Next turn                                                 |
| ------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `subagents: [routing]`          | The parent calls `ask_routing` with a task and receives the specialist’s result. | The original agent remains responsible.                   |
| `handoffs: [incident]`          | The agent calls `handoff` with a target and note. The run ends.                  | Start by name in the same thread to reach the new holder. |
| `handoffs: [person("support")]` | The thread records a human handoff.                                              | The application routes the thread to its human team.      |

### Trace a specialist call

In [subagents.ts](../examples/assistants/subagents.ts), the planner asks for a route. Look for events whose `parent` matches the planner run ID. A child inherits identity and thread context. Its wait pauses the parent too. Approve or decline the saved request using the eligible client.

Keep the delegation graph acyclic. Delegation depth is limited to four levels. Give each specialist only the tools it needs.

### Transfer an incident

In [handoffs.ts](../examples/assistants/handoffs.ts), Maya first consults diagnostics. Check that the thread still has no holder. After the explicit transfer, Lee reads the holder as `incident`. The next call by name on the same thread reaches the lead.

A handoff note becomes part of the conversation. Keep private information out of shared notes. A human handoff requires the host to notify the team and provide a way to respond. See [thread ownership](memory.md#threads-and-messages) and [engine behavior](guides/engine.md#handoffs).
