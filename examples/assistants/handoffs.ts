import assert from "node:assert/strict";
import { agent, createRuntime, tool } from "@agentkit/sdk";
import { scriptedModel, toolCall } from "@agentkit/sdk/testing";
import { z } from "zod";
const maya = { workspace: "north", user: "maya" };
const lee = { workspace: "north", user: "lee" };

const health = tool({
    name: "release_health",
    description: "Read the latest canary and production versions",
    input: z.object({ service: z.literal("checkout") }),
    effect: "read",
    async run() {
        return { production: 17, canary: 18, status: "health check failed" };
    },
});
const diagnostics = agent({
    name: "diagnostics",
    instructions: "Check the release monitor and return the observed versions.",
    tools: [health],
    model: scriptedModel([
        [toolCall("release_health", { service: "checkout" })],
        "Canary 18 failed its health check. Production is on 17.",
    ]),
});
const leadModel = scriptedModel(["Check the health endpoint on version 18 first."]);
const incident = agent({
    name: "incident",
    instructions: "Lead the investigation. Give one next check at a time.",
    model: leadModel,
});
const coordinator = agent({
    name: "coordinator",
    instructions: "Consult diagnostics. Transfer incident ownership only when requested.",
    subagents: [diagnostics],
    handoffs: [incident],
    model: scriptedModel([
        [toolCall("ask_diagnostics", { task: "Check the checkout rollout." })],
        "The canary failed its health check. Production is still on version 17.",
        [toolCall("handoff", { to: "incident", note: "Investigate canary 18." })],
    ]),
});
const room = { thread: "checkout-release", audience: "shared" } as const;
const runtime = createRuntime({
    agents: [coordinator],
    authorize: (scope, resource) =>
        scope.workspace === "north" &&
        (scope.user === "maya" || scope.user === "lee") &&
        resource.kind === "thread" &&
        resource.id === room.thread,
});
const first = runtime.for(maya);
const second = runtime.for(lee);
const initial = first.run(coordinator, "Why did the checkout rollout stop?", room);
assert.equal((await initial.result).status, "done");
const events = await first.runs.events(initial.id);
assert(
    events.some((e) => e.parent === initial.id && e.type === "call" && e.name === "release_health"),
);
assert.equal((await first.threads.get(room.thread))?.holder, undefined);

await first.run(coordinator, "Have the incident lead take over.", room).result;
assert.equal((await second.threads.get(room.thread))?.holder, "incident");
const next = await second.run("coordinator", "What should we check first?", room).result;
assert.equal(leadModel.requests.length, 1);
assert.equal(next.status, "done");
process.stdout.write(
    JSON.stringify(["4", (await second.threads.get(room.thread))?.holder, next.text]) + "\n",
);
await runtime.close();
