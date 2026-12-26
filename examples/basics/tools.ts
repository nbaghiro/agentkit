import assert from "node:assert/strict";
import { agent, createRuntime, tool } from "@agentkit/sdk";
import { scriptedModel, toolCall } from "@agentkit/sdk/testing";
import { z } from "zod";

const inventory = new Map([["north/notebook", 7]]);
const stock = tool({
    name: "stock",
    description: "Count items available in this store",
    input: z.object({ sku: z.string().min(1) }),
    effect: "read",
    async run({ sku }, ctx) {
        return { count: inventory.get(ctx.workspace + "/" + sku) ?? 0 };
    },
});
const model = scriptedModel([[toolCall("stock", { sku: "notebook" })], "Seven notebooks left."]);
const clerk = agent({
    name: "clerk",
    instructions: "Check stock before answering.",
    model,
    tools: [stock],
});
const sdk = createRuntime({ agents: [clerk], scope: { workspace: "north", user: "lee" } });
const result = await sdk.run(clerk, "Do we have notebooks?").result;
assert.equal(result.status, "done");
assert.match(JSON.stringify(model.requests[1]?.messages), /count.*7/);
process.stdout.write(result.text + "\n");
await sdk.close();
