# Connections and tool packs

Tools that act on someone's accounts need their credentials. Today the SDK asks the host for a credential and pauses the run when there is none; the host stores the accounts. A managed `@agentkit/sdk/connect` module and tool packs are planned.

## What works today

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

## Managing accounts

Your application handles provider redirects, state validation, encrypted credential storage, refresh and revocation. Store the verified account under the same identity that opened the wait. After the callback succeeds use the requesting user’s client to answer the wait. The runtime asks for credentials again. Never send a token as the answer.

See [connections.ts](../examples/connections.ts) for the question and connection flow. Managed OAuth and provider tool packs are [planned](../ROADMAP.md).

## Tests

The SDK tests cover opening and settling a connection wait and calling `credentials` again. Future OAuth flows and tool packs will need provider API simulations.
