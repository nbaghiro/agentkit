# Threads and memory

Try [shared threads](../examples/assistants/shared-threads.ts) and [private recall](../examples/basics/memory.ts).

The runtime manages context for one run, history for one thread and memories that outlive a thread.

| Layer          | Lifetime      | Holds                                                 | Built today       |
| -------------- | ------------- | ----------------------------------------------------- | ----------------- |
| In-run context | One run       | Tool calls and results as the run goes                | No management yet |
| Thread history | One thread    | Recent messages                                       | `memory.history`  |
| Memories       | Until deleted | Facts and preferences, per person, workspace or agent | `memory.memories` |

## Threads and messages

A thread is a conversation: one person's DM, a Slack channel thread, a web chat, a group text. Runs happen in threads.

### Thread and message types

```ts
interface Thread {
    id: string; // the product's id, e.g. "slack:T1:C9:1702.33"
    audience: "private" | "shared";
    participants: string[]; // people who have written in it
    holder?: string; // the agent a handoff gave it to
    handedOff?: string; // the person or team a handoff gave it to
}

type ThreadMessage = {
    id: string;
    role: "user" | "assistant";
    author: string; // a person's user id, or the agent's name for a reply
    text: string;
    run?: RunId; // the run that wrote or answered it
    at: string; // ISO time
};
```

Thread messages store text.

### Add and read messages

```ts
const client = runtime.for({ workspace, user });
await client.threads.add(id, { text, audience: "shared" }); // stores the message without a run
const run = client.run(agent, text, { thread: id }); // stores it and starts a run, or queues one
const messages = await client.threads.messages(id, { limit: 50 });
```

`run` with `thread` is the only way to start work in a thread. Passing the agent by name lets a handoff take effect: if the thread was handed to another agent, the run goes to that holder. Passing an agent object always runs that agent. Each queued message keeps the scope of its own speaker, even if another person starts a run in that thread.

`threads.add(id, { text, audience?, id? })` returns the stored message. An `id` from the platform makes the add idempotent for that person, so a channel's retry doesn't store the line twice. User and platform IDs may both contain colons. Retries also check the older message ID format for the same author. `threads.list()` returns `{ id }` for each thread the person can see, and `threads.get(id)` returns the `Thread` above.

### Visibility and pagination

Each thread is a row and each message is its own row, so adding a message writes one row and never rewrites the thread. A private thread belongs to its person; a shared thread belongs to the workspace. The first message fixes the audience for that person. A later attempt to change it fails with `invalid_input`. If a teammate creates a shared thread under an existing private thread’s ID, the private thread keeps its owner’s history and takes precedence for that owner. `threads.messages(id, { before, limit })` pages from a message id backwards and returns the page oldest first.

### The per-thread queue

- **One run at a time per thread.** A `run` while a run is active waits its turn, first come first served, through the store's `serial` lock (see [storage](operations/storage.md)). Waiting holds no database connection. `run.stop()` on a run still in line takes it out of the line, and it ends as `stopped` without running.
- **One speaker per run.** Each run answers one message from one person.

### Shared threads

Run `pnpm example shared-threads` to see how two people share a conversation.

- Each message reaches the model as a separate JSON block, for example `{"from":"maya","text":"…"}`. The runtime identifies the current speaker separately. A name typed inside the message stays part of its text.
- Access, credentials and [review permissions](approvals.md) follow the speaker. Personal memories stay out of shared recall, and the personal memory tools refuse access.
- Slack and Linq can record messages without starting a run. Slack responds to direct messages and app mentions. Linq responds in private chats. After a human handoff, the platform records messages for the host to handle. Use `threads.add` to backfill earlier messages. Once the human is done, `await client.threads.resume(id)` clears the handoff without replaying those messages. The built-in stores update the thread only if it still belongs to the same team. Custom stores need `resumeThread(owner, id, team)` for this operation.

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

A long run (a teammate working a queue, a 30-minute drafting job) can outgrow the window within one run. Today nothing manages that: when the provider reports a full context, the run ends as `limit` with code `context_window` and keeps its partial text (see [models](models.md)).

## Thread history

- **Recent messages.** A run in a thread gets the last `recent` messages (default 40) as history, filled newest first up to `chars` characters in all (default 100,000). A message that doesn't fit is cut with a note saying how much was left out, and older ones are dropped. History never starts on a reply, and empty messages are skipped, so one oversized or odd message can't stop every later run in the thread. A run's input is capped separately by `createRuntime({ maxInput })` (default 100,000 characters), as is `threads.add`. Subagent runs get no thread history.
- **Shared threads.** Each person's turn goes in as JSON `{"from", "text"}`, and the system prompt names the current speaker, so one message can't pose as another speaker.
- **Search.** With `history.search`, the agent gets a `search_thread` tool (effect `read`). It returns up to the 20 most recent messages in the thread that contain the query text, case-insensitive.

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

### Tools

With `memories: { per, tools: true }` the agent gets `search_memories` and `list_memories` (effect `read`), `add_memory` (effect `write`) and `delete_memory` (effect `delete`, so it asks by default). They work on the agent's own scope only, return at most 20 memories, and obey the audience filter: with `per: "user"` they're unavailable in a shared thread. `add_memory` for `workspace` or `agent` memories asks even under `guardrails: "allow"` (see [tools](tools.md#the-pipeline)). Each successful `add_memory` or `delete_memory` emits a `memory` event with `action` and `id`.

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

## Retention

Memories and threads persist until deleted. The store keeps run records and events until the person is erased.

`client.erase()` removes the person's runs and their events, private threads, personal memories, grants and other values. In shared threads it removes their messages, the replies of their runs and their place as a participant, and it deletes the shared memories they wrote. It then goes through every other run in the workspace, a page at a time, and takes out copies of their words: their turns and the assistant replies from their runs in shared-thread history (in run state and in `prompt` events), text that exactly matches one of their messages, and their name and answer on waits they answered, which become `by: ""` with no value. It throws `conflict` while the person has a run that is running or waiting, and when another run keeps changing while it works; stop the runs or run it again.

The built-in `search_thread`, `search_memories` and `list_memories` tools return attributed rows. Erasure replaces the departing person’s rows, including assistant replies identified by their source run, with `[erased]` in stored results, prompt history and output reviews, including when the source note was deleted earlier. If the model received a truncated result that included an erased row, the SDK removes that fragment as a whole.

> **Limit today.** Erasure cannot reliably identify quotes or paraphrases in generated text, arbitrary application tool payloads or workflow journals. Erasure reads every run and event in the workspace, so it gets slower as the workspace grows. Hosts with strict deletion duties should keep `tracePrompts` off.
