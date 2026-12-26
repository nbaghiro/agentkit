# Agentkit documentation

Start with [your first run](getting-started.md) or [five assistant walkthroughs](assistant-runs.md). The [SDK guide](../packages/sdk/README.md) describes usage. The [API reference](interface.md) covers signatures and defaults. For the exact types shipped in a build, use its exported TypeScript declarations.

## Build an assistant

| Goal                                                | Guide                                                                                          |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Configure identity, instructions and typed results  | [Agents](agents.md) and [scope](interface.md#scope)                                            |
| Choose a provider, route keys or configure fallback | [Models](models.md)                                                                            |
| Execute actions under policy                        | [Tools](tools.md), [approvals and questions](approvals.md), [connection waits](connections.md) |
| Keep context across turns                           | [Threads](threads.md) and [memory](memory.md)                                                  |
| Delegate or transfer ownership                      | [Subagents and handoffs](subagents.md)                                                         |
| Enforce a sequence of operations                    | [Workflows](workflows.md)                                                                      |
| Apply shared behavior                               | [Plugins](plugins.md)                                                                          |
| Reach users                                         | [Channels](channels.md), [React](react.md) and the [local playground](playground.md)           |

## Understand and operate it

| Goal                                       | Guide                                                                                                                          |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Follow a request from client to storage    | [Architecture](architecture.md) and [engine](engine.md)                                                                        |
| Persist state and recover interrupted work | [Storage](storage.md) and [durable execution](durable.md)                                                                      |
| Inspect events, usage and cost             | [Observability](observability.md)                                                                                              |
| Test assistants and adapters               | [Examples](../examples/README.md) and [test harness](testing.md)                                                               |
| Prepare a deployment                       | [Deployment](deployment.md), [security](security.md) and [troubleshooting](troubleshooting.md)                                 |
| Evaluate a version                         | [Status and limitations](status.md), [upgrading](upgrading.md), [changelog](../CHANGELOG.md) and [release process](release.md) |

Planned capabilities live on the [roadmap](../ROADMAP.md). You can report vulnerabilities [privately](../SECURITY.md).
