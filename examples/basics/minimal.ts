import { agent, createRuntime } from "@agentkit/sdk";
import { scriptedModel } from "@agentkit/sdk/testing";

const concierge = agent({
    name: "concierge",
    instructions: "Answer questions about the hotel.",
    model: scriptedModel(["Checkout is at noon."]),
});

const runtime = createRuntime({ agents: [concierge] });
const guest = runtime.for({ workspace: "hotel", user: "maya" });
const result = await guest.run(concierge, "When is checkout?").result;
await runtime.close();
if (result.status !== "done") throw new Error(result.status);
process.stdout.write(result.text + "\n");
