import assert from "node:assert/strict";
import { agent, createRuntime } from "@agentkit/sdk";
import { scriptedModel, toolCall } from "@agentkit/sdk/testing";

const routing = agent({
    name: "routing",
    instructions: "Find a rail itinerary.",
    model: scriptedModel(["Take the 09:10 direct train."]),
});
const planner = agent({
    name: "planner",
    instructions: "Ask routing before suggesting a train.",
    subagents: [routing],
    model: scriptedModel([
        [toolCall("ask_routing", { task: "Find a direct train to Ottawa." })],
        "The direct train leaves at 09:10.",
    ]),
});
const sdk = createRuntime({ scope: { workspace: "trips", user: "maya" }, agents: [planner] });
const run = sdk.run(planner, "Find a morning train to Ottawa.", { thread: "trip" });
const result = await run.result;
assert.equal(result.status, "done");
assert((await sdk.runs.events(run.id)).some((e) => e.parent === run.id));
assert.equal((await sdk.threads.get("trip"))?.holder, undefined);
process.stdout.write(result.text + "\n");
await sdk.close();
