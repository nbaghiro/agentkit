import assert from "node:assert/strict";
import { agent, askUser, createRuntime } from "@agentkit/sdk";
import { scriptedModel, toolCall } from "@agentkit/sdk/testing";

const help = agent({
    name: "help",
    instructions: "Explain how to return an order.",
    tools: [askUser],
    model: scriptedModel([
        "Open Orders and select Return.",
        [toolCall("ask_user", { question: "Which order?" })],
    ]),
});
const client = createRuntime({ agents: [help], scope: { workspace: "shop", user: "lee" } });
const run = client.run(help, "How do I return this?");
let streamed = "";
for await (const event of run) {
    if (event.type === "text") {
        streamed += event.delta;
        process.stdout.write(event.delta);
    }
}
const saved = await client.runs.events(run.id);
assert.equal(saved.at(-1)?.type, "done");
assert.equal(streamed, (await run.result).text);
process.stdout.write("\n");
const followUp = client.run(help, "Start a return.");
const [question] = (await followUp.result).waits;
assert.equal(question?.kind, "question");
await followUp.stop("Customer left");
assert.equal((await client.runs.get(followUp.id))?.status, "stopped");
assert.deepEqual(await client.waits.list(), []);
await client.close();
