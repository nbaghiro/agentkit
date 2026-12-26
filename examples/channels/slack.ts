import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { agent, createRuntime } from "@agentkit/sdk";
import { handler, slack } from "@agentkit/sdk/channels";
import { scriptedModel } from "@agentkit/sdk/testing";

const secret = randomUUID();
const posted = Promise.withResolvers<URLSearchParams>();
const channel = slack({
    token: "demo",
    secret,
    stream: false,
    async fetch(input, init) {
        if (
            typeof input !== "string" ||
            !input.endsWith("/chat.postMessage") ||
            typeof init?.body !== "string"
        )
            return Response.json({ ok: false, error: "unexpected_method" });
        posted.resolve(new URLSearchParams(init.body));
        return Response.json({ ok: true, ts: "1.2" });
    },
});
const helper = agent({
    name: "help",
    instructions: "Answer support requests.",
    model: scriptedModel(["Order 42 shipped."]),
});
const runtime = createRuntime({ agents: [helper], channels: [channel] });
const receive = handler(runtime, "slack", {
    agent: helper,
    identify: async ({ team, sender }) =>
        team === "T1" && sender === "U1" ? { workspace: "north", user: "maya" } : null,
});
const body = JSON.stringify({
    type: "event_callback",
    team_id: "T1",
    event_id: "E1",
    event: {
        type: "message",
        channel_type: "im",
        user: "U1",
        channel: "D1",
        text: "Order 42?",
        ts: "1.1",
    },
});
const timestamp = String(Math.floor(Date.now() / 1000));
const signature = createHmac("sha256", secret)
    .update("v0:" + timestamp + ":" + body)
    .digest("hex");
const request = (signed: string) =>
    new Request("http://localhost/slack", {
        method: "POST",
        body,
        headers: {
            "content-type": "application/json",
            "x-slack-request-timestamp": timestamp,
            "x-slack-signature": "v0=" + signed,
        },
    });
try {
    assert.equal((await receive(request("invalid"))).status, 401);
    assert.equal((await receive(request(signature))).status, 200);
    const message = await posted.promise;
    assert.equal(message.get("channel"), "D1");
    assert.equal(message.get("text"), "Order 42 shipped.");
    process.stdout.write(message.get("text") + "\n");
} finally {
    await runtime.close();
}
