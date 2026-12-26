import assert from "node:assert/strict";
import { agent, createRuntime, tool } from "@agentkit/sdk";
import { scriptedModel, toolCall } from "@agentkit/sdk/testing";
import { z } from "zod";
const maya = { workspace: "north", user: "maya" };

const order = { id: 42, customer: "Sam", status: "shipped", tracking: "ZX9" };
const sent = new Map<string, string>();
const draft = { id: 42, body: "Your order shipped today. Tracking number ZX9." };

const lookup = tool({
    name: "lookup_order",
    description: "Read a North order and its tracking number",
    input: z.object({ id: z.literal(42) }),
    effect: "read",
    async run({ id }, ctx) {
        assert.equal(ctx.workspace, "north");
        assert.equal(id, order.id);
        return order;
    },
});
const notify = tool({
    name: "notify_customer",
    description: "Send the reviewed message to the customer on this order",
    input: z.object({ id: z.literal(42), body: z.string().min(1) }),
    effect: "send",
    async run({ body }, ctx) {
        assert.equal(ctx.workspace, "north");
        sent.set(ctx.callId, `${order.customer} — ${body}`);
        return { delivered: true };
    },
});
const orders = agent({
    name: "orders",
    instructions: "Look up the shipment before drafting a factual customer update.",
    tools: [lookup, notify],
    model: scriptedModel([
        [toolCall("lookup_order", { id: 42 }, "lookup")],
        [toolCall("notify_customer", draft, "send")],
        "I sent Sam the tracking number.",
    ]),
});

const runtime = createRuntime({ agents: [orders] });
const sdk = runtime.for(maya);
const run = sdk.run(orders, "Check order 42 and send an update.", { thread: "order-42" });
const paused = await run.result;
assert.equal(paused.status, "waiting");
const [review] = paused.waits;
assert(review && review.kind === "approval" && review.tool === "notify_customer");
assert.deepEqual(review.input, draft);
assert.equal(sent.size, 0);

const answer = await sdk.approve(review.id);
assert.equal(answer.result?.status, "done");
assert.equal((await sdk.approve(review.id)).status, "already");
assert.deepEqual([...sent.values()], [`Sam — ${draft.body}`]);
process.stdout.write(JSON.stringify(["1", answer.result?.text, sent.size]) + "\n");
process.stdout.write(
    JSON.stringify([(await sdk.runs.events(run.id)).map((e) => e.type).join(" → ")]) + "\n",
);
await runtime.close();
