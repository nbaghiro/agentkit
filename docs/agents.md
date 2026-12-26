# Agents

Use an agent when a model should decide which tool to request next. Use a [workflow](workflows.md) when your application must enforce the order of the steps.

## Define the work

The [inventory assistant](../examples/tools.ts) has one read tool. Its input schema accepts a SKU. The tool obtains the workspace from its execution context. The returned count becomes input to the next model call. The example checks the second request so a convincing final sentence alone cannot pass the test.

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

Use [minimal.ts](../examples/minimal.ts) for a server initialized once with a new client per authenticated request. For a script dedicated to one user, supply `scope` in `createRuntime` as in [tools.ts](../examples/tools.ts). A workspace client can manage schedules and inspect workspace data. It cannot start a user run.

Use `thread` to continue a conversation and `context` to pass application data for this run. Neither grants access. Store the returned run ID with the host request.

## Handle results

- `done` carries text and, when available, validated output. Check for a handoff before assuming there is output.
- `waiting` exposes saved waits. Present the actual stored request and use [the appropriate answer method](approvals.md).
- `failed`, `limit` and `stopped` require a decision by your application. Inspect the code and any external receipt before retrying.

A dynamic `loadAgent(name, scope)` must enforce access to host configuration. Keep the definitions needed to resume previous runs available in every worker. See [dynamic loading](interface.md#loadagent) and the [model guide](models.md).
