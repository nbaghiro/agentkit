# Five assistant runs, from request to result

Follow the same three questions through each example. **Who is acting? What can the assistant do on its own? What actually changed when the run finished?**

| Request                                                                      | Configuration to look at                                | What to verify                                                        |
| ---------------------------------------------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------- |
| [1. Check my order and send an update](#1-check-my-order-and-send-an-update) | Read tool and send tool                                 | Looking up the order sends nothing. Approval sends one message.       |
| [2. Find time on my calendar](#2-find-time-on-my-calendar)                   | Question, account connection and private read           | Two pauses belong to the same run. No meeting is booked.              |
| [3. Credit a customer](#3-credit-a-customer)                                 | Amount threshold and a separate finance reviewer        | A small credit goes through. A larger one can be declined.            |
| [4. Investigate a failed release](#4-investigate-a-failed-release)           | Shared thread, specialist and handoff                   | A specialist can advise on one turn or own the next one.              |
| [5. Turn a meeting into tasks](#5-turn-a-meeting-into-tasks)                 | Workflow, typed extraction, journal and reviewed writes | Another runtime can resume the work without repeating the extraction. |

## Run the examples

Run `pnpm install --frozen-lockfile` from the repository root with Node 26. Each section links to one standalone [example](../../examples/README.md). The code uses the real SDK with in-memory data. `scriptedModel` supplies fixed replies so you can follow every tool call and decision without an API key.

In a server, create the runtime at startup. Bind a client with `runtime.for(scope)` after authenticating each request. The examples simulate separate requests in sequence. Each approval stands for a human clicking after reading the saved tool input. The human's identity comes from the session. The model cannot select who approves.

## 1. Check my order and send an update

**Maya** · “Check order 42 and send the customer an update. Show me the wording first.”

**Assistant** · “Order 42 shipped. Proposed message to Sam — Your order shipped today. Tracking number ZX9.”

**Maya** · “Send it.”

The assistant can look up an order immediately. Only the send tool can add a message to the sample delivery map. Its input includes the order ID and the draft. The application resolves the recipient from the order record so the model cannot supply an arbitrary address.

Run `pnpm example approvals` and follow the [complete TypeScript example](../../examples/assistants/approvals.ts).

1. The first model response requests a read. The runtime validates the ID, allows the read and returns the shipment details to the model.
2. The next response proposes a send. The default rule for `send` opens an approval. Display `review.input` in the product. The conversation above illustrates that UI.
3. Approval resumes the original run. The second click returns `already`. A fresh `sdk.run()` would create a separate request.
4. The tool's external effect and the assistant's final chat reply are separate. In production, send `ctx.callId` to a provider that supports idempotency. Store any business-level deduplication key in the product.

**Try the other path.** Decline the wait with `sdk.decline(review.id, { reason: "Remove the tracking number" })`. For that variant change the final scripted response and expect the delivery map to stay empty. Declining this action does not automatically produce a revised draft.

## 2. Find time on my calendar

**Maya** · “Find half an hour for a portfolio review tomorrow.”

**Assistant** · “Which calendar should I check?”

**Maya** · “Work.”

**App** · “Connect your work calendar.” Maya completes the connection.

**Assistant** · “You're free from 2 to 2:30 pm Toronto time. I haven't booked anything.”

This assistant has access to availability only. There is no event creation tool. The calendar service returns free windows and keeps meeting titles private.

Run `pnpm example connections` and follow the [complete TypeScript example](../../examples/assistants/connections.ts).

The first `answer` supplies a fact to the assistant. The second signals that the app has saved an account. On resume the runtime asks `credentials` again. Keep OAuth and credentials in the host. Never put a token in the user's answer. In this example the fixed-scope client is appropriate because there is just one user.

## 3. Credit a customer

**Maya** · “Credit $15 for the late shipment.” Later, “Credit $120 on the damaged order.”

**Finance review** · Lee sees a proposed $120 credit for order 85. A previous adjustment may already cover it, so Lee declines.

**Assistant** · “The $120 credit was declined. The $15 credit remains on order 84.”

Here the app lets a support agent issue up to $50 per call. The threshold is in cents, just like the validated tool input. Only Lee can approve larger credits in this workspace.

Run `pnpm example finance` and follow the [complete TypeScript example](../../examples/assistants/finance.ts).

**Why can the run be `done` after a decline?** Lee decided whether to perform one tool call. The assistant still completed its conversation with Maya. Lee receives the decision status. Maya can read her own final reply. The ledger is the evidence of what actually happened.

At exactly $50 the threshold allows the call. At $50.01 it asks. This rule applies to each call independently. A production ledger must enforce account ownership, remaining refundable balance, cumulative limits and duplicate protection in the same transaction as the credit.

## 4. Investigate a failed release

**Maya, in the release room** · “Why did the rollout stop?”

**Coordinator** · “The canary failed its health check. Production is still on version 17.”

**Maya** · “Have the incident lead take over.”

**Lee, in the same room** · “What should we check first?”

This is one conversation with two speakers and three agents. The coordinator can consult a diagnostics agent with a read tool. The incident lead takes the next turn only after a handoff. Neither agent has a deployment tool.

Run `pnpm example handoffs` and follow the [complete TypeScript example](../../examples/assistants/handoffs.ts).

**Follow the ownership change.** The first turn calls the generated `ask_diagnostics` tool. The child uses `release_health`, hands its finding back and leaves the coordinator in charge. The second turn changes the thread's holder. Lee starts a separate run under his own identity. Passing the name `"coordinator"` allows the runtime to follow the holder. Passing the object `coordinator` explicitly selects the coordinator.

The authorization callback is a two-person example. A product should check current room membership and distinguish reads from writes. Use a workspace credential for any shared monitoring tool. Everyone in the room can read the response.

## 5. Turn a meeting into tasks

**Maya** · “Take the launch meeting notes, extract the owners and show me the tasks before creating them.”

**App** · “Maya — publish the checklist. Lee — test checkout. Create both?”

**Maya, later** · “Approve.”

The required order is fixed. A workflow loads one snapshot, asks an agent to interpret it, and passes the validated output to a write tool. The tool's normal approval rule covers the whole batch. There is no second approval for the same list.

Run `pnpm example workflows` and follow the [complete TypeScript example](../../examples/assistants/workflows.ts).

| Point in the run                     | Notes reads | Model requests | Tasks created |
| ------------------------------------ | ----------: | -------------: | ------------: |
| Maya sees the draft                  |           1 |              1 |             0 |
| Another runtime opens the saved wait |           1 |              1 |             0 |
| Maya approves the original list      |           1 |              1 |             2 |

The workflow function runs again on resume. Its journal supplies the earlier step and agent results. Only the approved tool call needs to execute. If a newer notes revision must invalidate a draft, compare revision IDs at write time and request a new review.

Both runtimes here share a memory store in one Node process. For an actual process restart use [PostgreSQL](../operations/storage.md). For worker recovery and timers see [durable execution](../operations/durable.md). If a worker disappears during a write and the result is `unknown_outcome`, look up the external receipt before choosing a [reconciliation outcome](../operations/durable.md). An uncertain write may already have succeeded.

## Reading a run in your own product

Keep `run.id` with the originating request and `wait.id` with each review card. The first example emits this sequence.

```text
start → step → call → check → result
      → step → call → check → wait
                            → wait → check → result → text → step → done
```

The first `step` is the lookup request, and the second is the proposed send. The first `wait` records the request for approval. The next records the decision. The runtime checks the action again before executing it. Use `sdk.runs.events(run.id)` to inspect that history and `sdk.runs.follow(run.id)` for new stored events. A waiting result ends the current subscription. Reopen it for the same run after the decision.

For a new assistant, choose the smallest pattern that fits. Use a tool for an operation your app can perform, a subagent for advice, a handoff for ongoing ownership, and a workflow when the order of operations must be enforced by code.
