# Tools and the call pipeline

A tool is something an agent can do. Every call, whoever makes it, goes through one pipeline that decides whether it runs, waits for a person, or is blocked.

## Defining a tool

```ts
import { tool } from "@agentkit/sdk";
import { z } from "zod";

declare function refundInvoice(
    account: unknown,
    request: { invoice: string; amount: number; idempotencyKey: string },
): Promise<{ refundId: string }>;

const refund = tool({
    name: "billing_refund",
    description: "Refund part or all of an invoice.",
    input: z.object({ invoice: z.string(), amount: z.number() }),
    output: z.object({ refundId: z.string() }), // optional
    effect: "pay", // read | write | send | pay | delete; default write
    connection: "stripe", // the account `credentials` resolves
    timeout: "30s", // a Duration; default "60s"
    retry: true, // only for tools that use callId as an idempotency key
    toModel: (out) => `Refunded, id ${out.refundId}`, // optional shorter view
    async run({ invoice, amount }, ctx) {
        return refundInvoice(ctx.credential, { invoice, amount, idempotencyKey: ctx.callId });
    },
});
```

- **Names** match `^[a-zA-Z0-9_-]{1,64}$`, the API's rule for tool names, so `billing_refund` works and `billing.refund` fails at startup with `invalid_config`. A name must be unique within an agent, including the built-in tools it gets.
- **Schemas** are any Standard Schema with Standard JSON Schema support (zod 4 has it). They're converted to JSON Schema once, at startup. Input is validated before anything else, so a person is never asked to approve an invalid call. With `output`, the tool's return value is validated too; one that fails is logged and the model gets `Invalid tool output`.
- **`timeout`** is a `Duration`: one whole number and a unit, `ms`, `s`, `m`, `h` or `d` (`"30s"`, `"5m"`). Combinations such as `"1h30m"` aren't accepted. A duration that comes from data can be checked with `parseDuration(value)`, which throws `invalid_config` like startup does.
- **`ctx`**: `workspace`, `user` (the speaker; absent for workspace runs), `audience`, `thread`, `context` (the run's context), `callId`, `signal`, `credential` (what `credentials` resolved for `connection`) and `progress(data)`.
- **`callId`** is stable across retries and resumes. Tools that charge or send use it as their idempotency key.
- **`throw new ToolError("…")`** tells the model what went wrong. Any other throw is logged, and the model gets `Tool failed`.
- **Retries**: a tool with `effect: "read"`, or one that sets `retry: true`, gets up to 4 attempts on unexpected errors, with a short backoff. Any other tool runs once. A timeout is never retried: the model is told the tool timed out and, unless it's a read, that it may still complete.
- **`ctx.signal`** aborts on timeout or when the run stops. A tool should honour it; code that ignores it keeps running, and the runtime logs it when it finishes late.
- **Tools never pause halfway.** There is no `suspend` inside `run`. Every pause happens before a call (an approval or a missing connection) or is its own call (a question, through `askUser`). So `run` executes once per attempt.

### Asking the person a question

`askUser` is a built-in tool named `ask_user`, with input `{ question: string }` and effect `read`. It isn't added automatically: put it in the agent's `tools`.

```ts
import { agent, askUser } from "@agentkit/sdk";

const support = agent({
    name: "support",
    instructions: "Help with billing. Ask before guessing an invoice number.",
    model: "smart",
    tools: [askUser, refund],
});
```

A call goes through the pipeline like any other, then opens a question wait instead of running. The person answers with `client.answer(waitId, value)`, and `value` becomes the tool's result.

### Progress

`ctx.progress(data)` emits a `progress` event with JSON data. Each event is stored, so each call keeps at most 100, at most one per 100 ms, and each at most 4 KB of JSON. Anything over those limits is dropped without an error, as is progress sent after the call ended. Progress is left out entirely when an `afterTool` hook will check the output, since progress would skip that check.

## Access on the agent

API shorthand

```text
guardrails: "ask"                   // one level for every tool
guardrails: {
    tools: { billing_refund: { askAbove: { amount: 50 }, approvers: "finance" } },
    beforeTool: () => allow(),      // optional hooks; see plugins.md
}
```

`Guardrails` is `"allow"`, `"ask"`, or an object with optional `tools`, `beforeTool`, `afterTool` and `beforeReply`. A string sets the level of every tool, and has no hooks.

In `tools`, each entry is a level or a rule:

- Levels: `allow` (runs), `ask` (a person approves first), `block` (never runs; the model is told it was blocked).
- A rule is `{ askAbove?, approvers? }`. `askAbove` caps numeric inputs: a call within every cap runs, and one over a cap asks instead of failing. A capped field that's missing or isn't a number asks too. Without `askAbove`, the tool keeps its effect's default. `approvers` names who may approve, as a label resolved by `createRuntime({ approvers })`.

A tool not listed takes its level from its `effect`: reads run, everything else asks. A subagent is also held to every ancestor's level for the same tool, so it can never do more than its parent allows.

## Company policy on the runtime

```ts
policy: ({ workspace, user }) => ({
    block: ["delete"], // effects that never run
    ask: ["pay"], // effects that always ask, whatever the agent says
    waitsExpire: "24h", // how long a wait stays open; default 1h
    grantsExpire: "30d", // how long a remembered yes lasts; default 30d
});
```

Policy is JSON (a function may compute it, but what it returns is data), so it survives a restart and can be stored per workspace.

## The pipeline

Every call passes these steps in order. A step can make the outcome stricter, never looser.

| Step                | Decides                                                                          | Can                                                                                    |
| ------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 1. Validate         | The input matches the schema                                                     | Return the validation issues to the model                                              |
| 2. Policy and level | Company `block` and `ask`, then the agent's level and caps, then each ancestor's | Block, or ask                                                                          |
| 3. Checks           | `guardrails.beforeTool` on the agent, its plugins and the runtime's plugins      | Allow, ask, block, or change the input (a change goes back to step 1, at most 3 times) |
| 4. Connection       | `credentials` returns an account for `connection`                                | Open a connection wait                                                                 |
| 5. Question         | The tool is `askUser`                                                            | Open a question wait                                                                   |
| 6. Grants           | A stored "yes" for exactly this call                                             | Turn ask into run                                                                      |
| 7. Outcome          |                                                                                  | Run, open an approval wait, or block                                                   |

Each decision is recorded as a `check` event. Errors inside a step fail closed: a check that throws, or returns something other than a decision, makes the call ask, and the logger gets the error. A `change` that returns the input the call already has settles instead of starting another round. When `credentials` throws, the error is logged and the model is told the connection is unavailable.

Subagent and handoff calls go through steps 2 and 3 as well: they run unless guardrails name them, a subagent call has effect `read` and a handoff to a person has effect `send`, so company policy can ask for or block them.

When the model calls `add_memory` for workspace or agent memories, the call asks even under `guardrails: "allow"`, since those memories reach every person's prompt. Naming `add_memory` in `guardrails.tools` sets its level as usual.

A tool's result is cut at 32,768 characters for the model, with a note saying how many were left out. Events and the run's checkpoint hold what the model sees (after `toModel`), not the raw output, and a `call` event holds the input the checks let through. The run's transcript keeps the model's own messages verbatim, including tool inputs it wrote.

The same pipeline is used for model calls, subagent calls and calls from workflows (`ctx.tool`). A workflow's tool call has no agent guardrails, so its level comes from the tool's effect, and the runtime's plugins check it.

> **Not built yet:** calls arriving over MCP. When they are, they'll go through this pipeline too.

## Grants

Approving with `remember: true` stores a grant: this speaker, this agent, this thread, this tool, this effect and exactly this input. A later call runs without asking only when its validated input is deep-equal to the granted one. Grants live in the store, can be listed and revoked (`client.grants.list()` and `client.grants.delete(id)`), and expire after the policy's `grantsExpire` (default 30 days).

A grant is only stored or used when the tool's level is a plain level rather than a rule, so never for a tool with `askAbove` caps or an `approvers` label. It's also never used for an effect in `policy.ask`, a call a hook asked about, a shared-memory `add_memory`, a subagent's call, a workflow's call, a run with `context`, or a run without a person.

Exact matching is deliberate. Capped tools already need a person past their cap and are never granted, so a range grant would add a second way to reason about caps without covering a case that exists today.

## Tests

- Unit tests in `packages/sdk/src` cover each pipeline step's outcomes, a subagent never exceeding its parent, a changed input being re-checked, progress limits, grants and fail-closed hooks.
- The durable e2e test runs a tool call through Temporal and PostgreSQL, including a retry with the same `callId`.

> **Not built yet:** running the same scenarios on both drivers from one definition, and an MCP case.
