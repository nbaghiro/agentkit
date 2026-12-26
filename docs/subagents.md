# Delegation and handoffs

Run `pnpm example subagents` and `pnpm example handoffs`. Both programs use the public runtime. Their key difference is who handles the next message.

| Operation                       | Current turn                                                                     | Next turn                                                 |
| ------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `subagents: [routing]`          | The parent calls `ask_routing` with a task and receives the specialist’s result. | The original agent remains responsible.                   |
| `handoffs: [incident]`          | The agent calls `handoff` with a target and note. The run ends.                  | Start by name in the same thread to reach the new holder. |
| `handoffs: [person("support")]` | The thread records a human handoff.                                              | The application routes the thread to its human team.      |

## Trace a specialist call

In [subagents.ts](../examples/subagents.ts), the planner asks for a route. Look for events whose `parent` matches the planner run ID. A child inherits identity and thread context. Its wait pauses the parent too. Approve or decline the saved request using the eligible client.

Keep the delegation graph acyclic. Delegation depth is limited to four levels. Give each specialist only the tools it needs.

## Transfer an incident

In [handoffs.ts](../examples/handoffs.ts), Maya first consults diagnostics. Check that the thread still has no holder. After the explicit transfer, Lee reads the holder as `incident`. The next call by name on the same thread reaches the lead.

A handoff note becomes part of the conversation. Keep private information out of shared notes. A human handoff requires the host to notify the team and provide a way to respond. See [thread ownership](threads.md) and [engine behavior](engine.md#handoffs).
