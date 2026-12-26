import assert from "node:assert/strict";
import { agent, createRuntime, tool } from "@agentkit/sdk";
import { scriptedModel, toolCall } from "@agentkit/sdk/testing";
import { z } from "zod";
const maya = { workspace: "north", user: "maya" };
const lee = { workspace: "north", user: "lee" };

const ledger: number[] = [];
const credit = tool({
    name: "issue_credit",
    description: "Issue a USD store credit for a North order, in integer cents",
    input: z.object({ order: z.number().int(), cents: z.number().int().positive() }),
    effect: "pay",
    async run({ order, cents }, ctx) {
        assert.equal(ctx.workspace, "north");
        ledger.push(cents);
        return { order, creditedCents: cents };
    },
});
const support = agent({
    name: "support",
    instructions: "Issue only the requested amount. Report the actual tool outcome.",
    tools: [credit],
    guardrails: {
        tools: { issue_credit: { askAbove: { cents: 5000 }, approvers: "finance" } },
    },
    model: scriptedModel([
        [toolCall("issue_credit", { order: 84, cents: 1500 })],
        "I issued $15 on order 84.",
        [toolCall("issue_credit", { order: 85, cents: 12000 })],
        "The $120 credit was declined. The $15 credit remains on order 84.",
    ]),
});
const runtime = createRuntime({
    agents: [support],
    approvers: async (label, scope) =>
        label === "finance" && scope.workspace === "north" ? ["lee"] : [],
});
const rep = runtime.for(maya);
const finance = runtime.for(lee);
const thread = "customer-137";
const small = await rep.run(support, "Credit $15 on order 84.", { thread }).result;
assert.equal(small.status, "done");
assert.deepEqual(ledger, [1500]);

const large = rep.run(support, "Credit $120 on order 85.", { thread });
const [pending] = (await large.result).waits;
assert(pending?.kind === "approval" && pending.approvers === "finance");
const review = await finance.waits.get(pending.id);
assert(review);
assert.deepEqual(review.input, { order: 85, cents: 12000 });
const decision = await finance.decline(review.id, { reason: "Check the prior adjustment." });
assert.equal(decision.status, "declined");
assert.equal(decision.result, undefined);
const final = (await rep.runs.get(large.id))?.result;
assert.equal(final?.status, "done");
assert.deepEqual(ledger, [1500]);
process.stdout.write(JSON.stringify(["3", decision.status, final.text, ledger]) + "\n");
await runtime.close();
