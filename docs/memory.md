# Memory

The runtime manages context for one run, history for one thread and memories that outlive a thread.

| Layer          | Lifetime      | Holds                                                 | Built today       |
| -------------- | ------------- | ----------------------------------------------------- | ----------------- |
| In-run context | One run       | Tool calls and results as the run goes                | No management yet |
| Thread history | One thread    | Recent messages                                       | `memory.history`  |
| Memories       | Until deleted | Facts and preferences, per person, workspace or agent | `memory.memories` |

## The `memory` field

An agent's `memory` is either a scope string or a settings object, as `data.ts` defines them:

```ts
type MemoryScope = "user" | "agent" | "workspace";

type MemorySettings = {
    history?: false | number | { recent?: number; chars?: number; search?: boolean };
    memories?:
        | MemoryScope
        | false
        | {
              per: MemoryScope;
              tools?: boolean;
              recall?: { important?: number; relevant?: number };
          };
};
```

A string is shorthand for `{ memories: scope }`, so `memory: "user"` recalls the speaker's memories and leaves history at its defaults. A number for `history` is the `recent` count, and `false` turns history off.

```ts
import { agent } from "@agentkit/sdk";

const assistant = agent({
    name: "assistant",
    instructions: "Help with planning.",
    model: "smart",
    memory: {
        history: { recent: 40, chars: 100_000, search: true },
        memories: { per: "user", tools: true, recall: { important: 5, relevant: 8 } },
    },
});
```

Memories are off unless `memories` is set. An agent recalls and writes memories of one scope, its `per`.

## In-run context

A long run (a teammate working a queue, a 30-minute drafting job) can outgrow the window within one run. Today nothing manages that: when the provider reports a full context, the run ends as `limit` with code `context_window` and keeps its partial text (see [models.md](models.md)).

> **Not built yet:** clearing old tool results through the provider's context editing (`clearToolResults`), server-side compaction past a token threshold, and a compact-and-retry on overflow. Both provider features would keep the transcript append-only.

## Thread history

- **Recent messages.** A run in a thread gets the last `recent` messages (default 40) as history, filled newest first up to `chars` characters in all (default 100,000). A message that doesn't fit is cut with a note saying how much was left out, and older ones are dropped. History never starts on a reply, and empty messages are skipped, so one oversized or odd message can't stop every later run in the thread. A run's input is capped separately by `createRuntime({ maxInput })` (default 100,000 characters), as is `threads.add`. Subagent runs get no thread history.
- **Shared threads.** Each person's turn goes in as JSON `{"from", "text"}`, and the system prompt names the current speaker, so one message can't pose as another speaker.
- **Search.** With `history.search`, the agent gets a `search_thread` tool (effect `read`). It returns up to the 20 most recent messages in the thread that contain the query text, case-insensitive.

> **Not built yet:** a rolling summary of older messages (folding the oldest 20 into a summary of at most 200 words once the thread passes `recent + 20`, written by a `memory.model` role and kept per thread), and provenance on summaries so forgetting a message can rebuild them.

## Memories

### What a memory is

```ts
type Memory = {
    id: string;
    per: MemoryScope;
    owner: string; // the user, the workspace, or the agent's name
    author: string; // who wrote it; "" for the workspace itself
    text: string;
    importance: number; // 0 to 1; default 0.5
    updated: string; // ISO time
};
```

### Recall, every run

- **Important memories**: up to `recall.important` (default 5) with importance at least 0.7, highest importance first, then most recently updated.
- **Relevant memories**: up to `recall.relevant` (default 8), found by keyword search with the run's input. A memory scores one point for each word of the input its text contains; ties go to higher importance, then the most recently updated.
- Both lists are merged without duplicates and added to the system prompt as remembered data, marked as never being instructions.
- **Audience filter**: `user` memories are recalled only in a private run with a person, never in a shared thread. `agent` memories are only the agent's own. Another person's memories are never read.
- **Access**: a person always reads their own `user` memories. `workspace` and `agent` memories are read in a person's run only when `createRuntime({ authorize })` returns `true` for `{ kind: "memory", id: "workspace:<workspace>" }` or `"agent:<name>"`; writing them needs `write: true` as well. Without `authorize`, only workspace runs (no person) see them.

> **Not built yet:** vector search and embeddings (`createRuntime({ embedder })`), rank fusion, a recency boost, and a stable cached block for important memories separate from the relevant ones.

### Tools

With `memories: { per, tools: true }` the agent gets `search_memories` and `list_memories` (effect `read`), `add_memory` (effect `write`) and `delete_memory` (effect `delete`, so it asks by default). They work on the agent's own scope only, return at most 20 memories, and obey the audience filter: with `per: "user"` they're unavailable in a shared thread. `add_memory` for `workspace` or `agent` memories asks even under `guardrails: "allow"` (see [tools.md](tools.md#the-pipeline)). Each successful `add_memory` or `delete_memory` emits a `memory` event with `action` and `id`.

### API

Memories are read and written through a client. A person's client (`runtime.for({ workspace, user })`) handles every scope, subject to the access rules above; the workspace client (`runtime.workspace(id)`) handles `workspace` and `agent` memories.

```ts
const client = runtime.for({ workspace: "acme", user: "maya" });

await client.memory.list({ per: "user" });
await client.memory.search({ query: "flights" });
const note = await client.memory.add({ text: "Prefers aisle seats", importance: 0.8 }); // per defaults to "user"
await client.memory.update(note.id, { text: "Prefers aisle seats on long flights" });
await client.memory.delete(note.id);
```

`add` takes `owner` only for `agent` memories (the agent's name); a `user` memory belongs to the speaker and a `workspace` memory to the workspace. Only a memory's author can update or delete it. `delete` removes the memory.

> **Not built yet:** learning memories after each run. The plan: when `learn` is on, a job queued when the run finishes (idempotent per run id) gives a small model the speaker's messages, the reply and up to 15 related memories, and it returns `add`, `update` and `retire` operations. What the person said outranks what the assistant suggested, a change is written as "X (changing from Y)" with the old memory retired, and dates are absolute. From a shared thread only `workspace` and `agent` memories would be learned. Writes for one owner would take a lock. Retiring a memory instead of deleting it, and a `memory` event for updates, are part of the same work.

## Retention

Memories and threads are kept until deleted. Not built yet: retention of run records and events (`retention.records`); today they're kept until the person is erased.

`client.erase()` removes the person's runs and their events, private threads, personal memories, grants and other values. In shared threads it removes their messages, the replies of their runs and their place as a participant, and it deletes the shared memories they wrote. It then goes through every other run in the workspace, a page at a time, and takes out copies of their words: their turns in shared-thread history (in run state and in `prompt` events), text that exactly matches one of their messages, and their name and answer on waits they answered, which become `by: ""` with no value. It throws `conflict` while the person has a run that is running or waiting, and when another run keeps changing while it works; stop the runs or run it again.

> **Limit today:** words the model rewrote or quoted inside its own text, tool inputs or tool results aren't found, and neither are copies in workflow journals that don't match a message exactly. Erasure reads every run and event in the workspace, so it gets slower as the workspace grows. Hosts with strict deletion duties should keep `tracePrompts` off.

## Tests

- `data.test.ts`: the memory shorthand, personal recall kept out of shared threads, and memory tools refused for personal memories on shared threads.
- `store.test.ts`: memory rows on the in-memory and Postgres stores, run by one contract suite.
- `safety.test.ts`: the review before a shared memory write, and history kept within its budget.

> **Not built yet:** scenarios for learning and summaries, and evals with a real model ([observability.md](observability.md)).
