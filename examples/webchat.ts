import assert from "node:assert/strict";
import { agent, createRuntime } from "@agentkit/sdk";
import { handler, web } from "@agentkit/sdk/channels";
import { scriptedModel } from "@agentkit/sdk/testing";
import { createChatSession } from "@agentkit/sdk/react";

const help = agent({
    name: "help",
    instructions: "Answer shipping questions.",
    model: scriptedModel(["Two days.", "Yes, including Friday."]),
});
const runtime = createRuntime({ agents: [help], channels: [web()] });
const chat = handler(runtime, "web", {
    agent: help,
    identify: async () => ({ workspace: "shop", user: "maya" }),
});

const session = createChatSession({
    url: "http://localhost",
    fetch: async (input, init) => chat(new Request(input, init)),
});
await session.send("How long is delivery?");
const thread = session.getState().thread;
assert(thread);
await session.send("Including Friday?");
const state = session.getState();
assert.equal(state.thread, thread);
assert.equal(state.status, "idle");
assert.match(JSON.stringify(state.items), /including Friday/);
process.stdout.write(JSON.stringify(state.items) + "\n");
session.stop();
await runtime.close();
