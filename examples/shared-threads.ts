import assert from "node:assert/strict";
import { agent, createRuntime } from "@agentkit/sdk";
import { scriptedModel } from "@agentkit/sdk/testing";

const standup = agent({
    name: "standup",
    instructions: "Summarize the team's plans.",
    model: scriptedModel(["Recorded.", "Maya owns QA."]),
});
const runtime = createRuntime({
    agents: [standup],
    authorize: (actor, resource) =>
        actor.workspace === "studio" &&
        ["maya", "lee"].includes(actor.user ?? "") &&
        resource.kind === "thread" &&
        resource.id === "launch",
});
const room = { thread: "launch", audience: "shared" } as const;
const maya = runtime.for({ workspace: "studio", user: "maya" });
const lee = runtime.for({ workspace: "studio", user: "lee" });
await maya.run(standup, "I own QA.", room).result;
const reply = await lee.run(standup, "Who owns QA?", room).result;
assert.equal(reply.status, "done");
const messages = await lee.threads.messages(room.thread);
assert.deepEqual(
    messages.filter((m) => m.role === "user").map((m) => m.author),
    ["maya", "lee"],
);
assert.deepEqual((await maya.threads.get(room.thread))?.participants, ["maya", "lee"]);
process.stdout.write(reply.text + "\n");
await runtime.close();
