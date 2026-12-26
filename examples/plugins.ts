import assert from "node:assert/strict";
import { agent, allow, block, createRuntime, plugin, tool } from "@agentkit/sdk";
import { scriptedModel, toolCall } from "@agentkit/sdk/testing";
import { z } from "zod";

const customers = new Set(["sam"]);
const remove = tool({
    name: "remove_customer",
    description: "Delete a customer",
    effect: "delete",
    input: z.object({ id: z.string() }),
    async run({ id }) {
        return customers.delete(id);
    },
});
const retention = plugin({
    name: "retention",
    guardrails: {
        beforeTool: (call) =>
            call.name === remove.name ? block("Customer records are on hold.") : allow(),
    },
});
const help = agent({
    name: "help",
    instructions: "Handle customer requests.",
    tools: [remove],
    guardrails: "allow",
    model: scriptedModel([[toolCall(remove.name, { id: "sam" })], "The record is on hold."]),
});
const sdk = createRuntime({
    agents: [help],
    plugins: [retention],
    scope: { workspace: "support", user: "maya" },
});
const run = sdk.run(help, "Delete Sam's account.");
const result = await run.result;
assert.equal(result.status, "done");
assert(customers.has("sam"));
assert.match(JSON.stringify(await sdk.runs.events(run.id)), /Customer records are on hold/);
process.stdout.write(result.text + "\n");
await sdk.close();
