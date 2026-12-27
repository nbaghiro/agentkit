# Approvals, questions and connections

Try [a shipping approval](../examples/assistants/approvals.ts), [a finance reviewer](../examples/assistants/finance.ts) or [an account connection](../examples/assistants/connections.ts).

A run can pause for a review, a question or a missing account. An authorized client settles the saved wait. Persistent storage lets the application restart between the request and its answer.

## The shape

`Wait` is a union by `kind`, exported from `@agentkit/sdk` with its members `ApprovalWait`, `QuestionWait` and `ConnectionWait`.

```ts
type Wait = ApprovalWait | QuestionWait | ConnectionWait;

type WaitBase = {
    id: WaitId;
    run: RunId;
    workspace: string;
    askedBy: string; // the speaker whose call opened it; "" for a workspace run
    callId: string;
    tool: string; // the tool, workflow step or agent the wait is about
    effect: Effect;
    input: unknown; // the tool input, the output or reply under review, or the question
    expires: string; // ISO time
    status: "open" | "approved" | "declined" | "answered" | "expired" | "cancelled";
    answer?: { by: string; at: string; value?: unknown };
};
type ApprovalWait = WaitBase & {
    kind: "approval";
    approvers?: string; // a reviewer label; without it only askedBy answers
    review?: "output" | "reply"; // set when it reviews a tool's output or the agent's reply
    remember?: boolean; // the asker chose to keep a grant
};
type QuestionWait = WaitBase & { kind: "question" };
type ConnectionWait = WaitBase & { kind: "connection" };
```

## Where each kind comes from

- **approval**: the call pipeline decided _ask_ ([tools](tools.md)), or a workflow called `ctx.approval`.
- **question**: the model called the `ask_user` tool (`{ question }`, effect `read`), or a workflow called `ctx.ask`. The tool is exported as `askUser` and isn't added automatically: put it in an agent's `tools` to let the agent ask.
- **connection**: a tool has a `connection` and `createRuntime({ credentials })` returned nothing for it.

## Answering

```ts
const client = runtime.for({ workspace, user }); // the signed-in responder
// Choose one action for this wait.
await client.approve(id); // or client.approve(id, { edits, remember })
await client.decline(id); // or client.decline(id, { reason })
await client.answer(id, value); // a question
await client.answer(id); // a connection, once the account is saved
```

Each call resolves to an `Answer`: `{ status, run, result? }` once the wait is settled, where `result` is the resumed run's result for the person whose run it is.

## Rules

1. **Who may answer.** When `approvers` is set, the people `createRuntime({ approvers })(label, initiatingScope)` returns, and never `askedBy`. Without `createRuntime({ approvers })`, nobody can answer such a wait and it expires. When it isn't set, only `askedBy` answers. For a workspace run (one a schedule started, `askedBy: ""`), that is the workspace client from `runtime.workspace(id)`. There is no separate owner or admin path: a host gives its admins the workspace client, or names an `approvers` label.
2. **The responder uses their own scope.** The runtime matches the workspace, checks the client's user against the wait and records that user in `answer.by`. Response options take no `by`, and an unexpected option throws `invalid_input`. The original run resumes under its initiating scope, including the original connection and policy.
3. **Bound to the input.** An approval covers that tool with that exact input. `edits` send the edited call back to step 1 of the pipeline, so an edit can't slip past a cap.
4. **Answered once.** A second answer from the asker or an eligible approver gets `{ status: "already", run, settled, by? }`: `settled` is how the wait ended and `by` names who answered, when a person did. The Slack and Linq handlers turn it into a notice ("That request was already answered."). Anyone else gets `wait_unavailable`, as for a wait that doesn't exist.
5. **Expiry.** `expires` comes from `policy.waitsExpire` (default `"1h"`). An expired wait emits `wait` with `status: "expired"`, and the model is told the call didn't happen.
6. **A decline's reason reaches the model** in place of the tool's result, so it can explain or try another way. Every kind of wait can be declined, including questions and connections. Declining an output or reply review stops that output or reply; a reason is recorded but can't edit it.
7. **`remember: true`** stores a grant, so the same person's later calls to that tool with exactly the same input run without asking (see [tools](tools.md)).
8. **Answers are capped** at `maxInput` characters as JSON (default 100,000).

## Listing

`runtime.waits.list()` returns open waits visible to the scoped actor, optionally filtered by `{ thread, kind }`, newest first, including after a restart. `{ status: "expired" }` (or any other settled status) lists the newest 500 matching waits the caller can see, ordered by run creation time. For smaller pages use `limit` (1–500). To continue, pass the last wait’s ID as `before` with the same filters. An unknown, hidden or no longer matching cursor returns an empty page. A product's "waiting on you" list reads it, and so does the Linq handler when a person replies YES or NO in a private chat.

## Connection waits

A tool names the account it needs with `connection`, and the runtime asks the host's `credentials` resolver for it before the tool runs:

```ts
import { createRuntime, tool } from "@agentkit/sdk";
import { z } from "zod";

declare function savedAccount(provider: string, user: string | undefined): Promise<unknown>;
declare function searchMail(account: unknown, query: string): Promise<string[]>;

const searchGmail = tool({
    name: "gmail_search",
    description: "Search the person's mail.",
    input: z.object({ query: z.string() }),
    effect: "read",
    connection: "google",
    run: ({ query }, ctx) => searchMail(ctx.credential, query),
});

const runtime = createRuntime({
    async credentials(provider, scope, { audience }) {
        // In a shared thread everyone reads the output, so don't use the speaker's own account.
        if (audience === "shared") return undefined;
        return savedAccount(provider, scope.user);
    },
});
```

- `credentials(provider, scope, { audience, thread })` runs at step 4 of the [pipeline](tools.md#the-pipeline), after the checks. What it returns is passed to the tool as `ctx.credential`.
- When it returns `null` or `undefined`, the call opens a `connection` wait instead of running. The host shows the person how to connect, saves the account, then settles the wait with `client.answer(waitId)` and no value. The run continues and asks `credentials` again; if there's still no account, it opens another wait.
- When it throws, the error is logged and the model is told the connection is unavailable.
- Whose account to use is the resolver's decision: the speaker's, the workspace's, or none in a shared thread. There is no per-agent setting for it.

### Managing accounts

Your application handles provider redirects, state validation, encrypted credential storage, refresh and revocation. Store the verified account under the same identity that opened the wait. After the callback succeeds use the requesting user’s client to answer the wait. The runtime asks for credentials again. Never send a token as the answer.

See [connections.ts](../examples/assistants/connections.ts) for the question and connection flow.

## Storage

Waits live in their run's record (see [storage](operations/storage.md)), and the record's `version` is a compare-and-set: answering saves the settled wait only if nobody changed the run since it was read, so only one answer wins a race. Settled waits are kept in the store after the run moves past them, which is how a later answer learns who settled the wait (`store.wait(workspace, id)`). The answer is checked (who may answer, the kind of response, edits against the tool's schema, size) before that save. On Temporal, expiry is a workflow that starts at the expiry time; in-process it is a timer, re-armed when a runtime starts with the same store (see [durable](operations/durable.md)). Inputs and answers are stored as JSON.
