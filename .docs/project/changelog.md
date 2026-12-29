# Changelog

## Unreleased

- Record web messages and widget actions during human handoff. Hosts can return a thread to the assistant with `client.threads.resume(id)`.
- Erase assistant replies from shared history when their initiating user is deleted, including saved prompts in paused conversations.

## 0.1.0-rc.1

Initial developer preview for Node 24 and later.

- Define agents, tools, plugins and sequential workflows in TypeScript.
- Bind a client to an authenticated identity. Manage conversations, approvals, questions, connection waits and memory.
- Choose among seven model adapters. Test deterministically with scripted model responses.
- Persist runs in PostgreSQL and run durable workflows and schedules on Temporal.
- Deliver replies through web chat, Slack, Linq or a host adapter. Build a browser client with React.
- Explore 17 executable examples, five step-by-step walkthroughs and a local playground.

Install from a verified tarball. Existing preview users should read the [upgrade notes](upgrading.md), especially changes to channel handlers and unversioned storage. See [known limits](status.md#known-limits) before deployment.
