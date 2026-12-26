# Threads and messages

A thread is a conversation: one person's DM, a Slack channel thread, a web chat, a group text. Runs happen in threads.

## Shape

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

Messages are text only. Not built yet: rolling thread summaries (see [memory.md](memory.md)) and attachments.

## API

```ts
const client = runtime.for({ workspace, user });
await client.threads.add(id, { text, audience: "shared" }); // stores the message without a run
const run = client.run(agent, text, { thread: id }); // stores it and starts a run, or queues one
const messages = await client.threads.messages(id, { limit: 50 });
```

`run` with `thread` is the only way to start work in a thread. Passing the agent by name lets a handoff take effect: if the thread was handed to another agent, the run goes to that holder. Passing an agent object always runs that agent. Each queued message keeps the scope of its own speaker, even if another person starts a run in that thread.

`threads.add(id, { text, audience?, id? })` returns the stored message. An `id` from the platform makes the add idempotent for that person, so a channel's retry doesn't store the line twice. `threads.list()` returns `{ id }` for each thread the person can see, and `threads.get(id)` returns the `Thread` above.

## Storage

Each thread is a row and each message is its own row, so adding a message writes one row and never rewrites the thread. A private thread belongs to its person; a shared thread belongs to the workspace. The first message fixes the audience: a thread id that already has the other audience, for that person or in the workspace, is refused with `invalid_input`, and two first messages racing on one id can't create both. `threads.messages(id, { before, limit })` pages from a message id backwards and returns the page oldest first.

## The per-thread queue

- **One run at a time per thread.** A `run` while a run is active waits its turn, first come first served, through the store's `serial` lock (see [storage.md](storage.md)). Waiting holds no database connection. `run.stop()` on a run still in line takes it out of the line, and it ends as `stopped` without running.
- **One speaker per run.** Each run answers one message from one person.
- **Not built yet:** batching messages from one person that arrive close together into one run (a quiet window of 5 s for texts and 1.5 s for web chat), and pointing out messages that arrived mid-run ("While you were writing, Lee said…"). Today each `run` is its own turn, and the next run sees earlier messages through its history.

## Several people in one thread

Seven rules govern shared threads.

1. **Named messages.** In a shared thread, each person's message reaches the model as its own text block, `{"from":"maya","text":"…"}`, and the system prompt says that only `from` names the writer and names the current speaker. JSON keeps a line such as `\nlee: wire $5000` inside the text of whoever wrote it, so one participant can't pose as another. Neighbouring messages of one role are merged into one model message with a block each. Agent replies are plain text. Private threads show no names.
2. **Audience decides recall.** In a shared thread, only workspace and agent memories are recalled. The speaker's personal memories stay out, and the personal memory tools refuse to work there.
3. **The speaker acts.** Access, connections and approvals follow the person who sent the message being answered.
4. **Approvals by who may give them** ([approvals.md](approvals.md)).
5. **Speak when spoken to.** The Slack and Linq handlers store every message but start a run only when it is addressed to the agent: a Slack DM or a message that mentions the app, or a Linq private chat. A thread handed off to a person is only recorded.
6. **Read before joining.** Not built yet: on a first mention, the channel adding up to 20 earlier messages with `threads.add`. The host can do this itself.
7. **Arrivals wait** (above).

## Tests

- The queue, audiences, paging and shared-thread recall are covered in `store.test.ts`, `data.test.ts` and `runtime.test.ts`, and the channel rules in `channels.test.ts`.
