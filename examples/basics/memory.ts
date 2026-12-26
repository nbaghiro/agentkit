import assert from "node:assert/strict";
import { agent, createRuntime } from "@agentkit/sdk";
import { scriptedModel } from "@agentkit/sdk/testing";

const model = scriptedModel(["I suggest a window seat.", "Which seat do you prefer?"]);
const travel = agent({
    name: "travel",
    instructions: "Help select a seat.",
    memory: "user",
    model,
});
const runtime = createRuntime({ agents: [travel] });
const maya = runtime.for({ workspace: "trips", user: "maya" });
const lee = runtime.for({ workspace: "trips", user: "lee" });
const note = await maya.memory.add({ text: "Prefers a window seat", importance: 1 });
for (const client of [maya, lee]) {
    const result = await client.run(travel, "Which seat?", { thread: "london" }).result;
    assert.equal(result.status, "done");
    process.stdout.write(result.text + "\n");
}
assert.match(model.requests[0]?.system ?? "", /Prefers a window seat/);
assert.doesNotMatch(model.requests[1]?.system ?? "", /Prefers a window seat/);
await maya.memory.delete(note.id);
assert.deepEqual(await maya.memory.list(), []);
await runtime.close();
