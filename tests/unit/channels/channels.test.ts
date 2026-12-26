import { createHmac } from "node:crypto";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import {
    agent,
    createRuntime,
    memoryStore,
    tool,
    widget,
    type Delivery,
} from "../../../sdk/src/runtime.ts";
import { scriptedModel, toolCall } from "../../../sdk/src/testing.ts";
import { ModelError } from "../../../sdk/src/core/errors.ts";
import { channel, handler, linq, optedOut, slack } from "../../../sdk/src/channels/channels.ts";
import type { Actor } from "../../../sdk/src/core/engine.ts";
import { demo } from "../../../sdk/src/playground.ts";

const scope = { workspace: "work", user: "maya" };
const url = "http://localhost";
const timestamp = String(Math.floor(Date.now() / 1000));
const secret = Buffer.from("test signing secret").toString("base64");
function signed(data: object, platform = "slack", time = timestamp) {
    const body = JSON.stringify(data);
    const headers: Record<string, string> =
        platform === "slack"
            ? {
                  "x-slack-request-timestamp": time,
                  "x-slack-signature":
                      "v0=" +
                      createHmac("sha256", secret)
                          .update("v0:" + time + ":" + body)
                          .digest("hex"),
              }
            : {
                  "webhook-id": "event",
                  "webhook-timestamp": time,
                  "webhook-signature":
                      "v1," +
                      createHmac("sha256", Buffer.from(secret, "base64"))
                          .update("event." + time + "." + body)
                          .digest("base64"),
              };
    return new Request(url, { method: "POST", headers, body });
}
type Call = { method: string; path: string; body: Record<string, unknown> };
// A stand-in for the Slack and Linq APIs: records each call and answers like the platform.
function platform() {
    const calls: Call[] = [];
    let down = 0;
    let status = 200;
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
        const target = new URL(input instanceof Request ? input.url : input);
        const raw = typeof init?.body === "string" ? init.body : "";
        const body: Record<string, unknown> = raw.startsWith("{")
            ? JSON.parse(raw)
            : Object.fromEntries(
                  [...new URLSearchParams(raw)].map(([k, v]) => [
                      k,
                      v.startsWith("[") || v.startsWith("{") ? JSON.parse(v) : v,
                  ]),
              );
        if (down > 0) {
            down--;
            return Response.json({ ok: false, error: "internal_error" }, { status: 500 });
        }
        if (status !== 200) return Response.json({ error: { code: 2024 } }, { status });
        calls.push({ method: init?.method ?? "GET", path: target.pathname, body });
        const n = String(calls.length);
        return Response.json({ ok: true, ts: "100." + n, message: { id: "m" + n } });
    };
    return {
        calls,
        fetch,
        fail(times: number) {
            down = times;
        },
        refuse(code: number) {
            status = code;
        },
        sent: (path: string) => calls.filter((c) => c.path.endsWith(path)),
        // One entry per message: Slack posts and edits, and Linq sends with their bubbles joined.
        texts: () => {
            const out: { key: string; text: string }[] = [];
            for (const c of calls) {
                if (c.path.endsWith("chat.postMessage") || c.path.endsWith("chat.update"))
                    out.push({ key: "", text: String(c.body.text) });
                if (!c.path.endsWith("/messages")) continue;
                const m = c.body.message as {
                    parts: { value?: string }[];
                    idempotency_key: string;
                };
                const key = m.idempotency_key.replace(/:\d+$/, "");
                const text = m.parts.map((p) => p.value ?? "").join("");
                const last = out.at(-1);
                if (last && last.key === key) last.text += "\n\n" + text;
                else out.push({ key, text });
            }
            return out.map((o) => o.text);
        },
    };
}
const mention = (id: string, text: string, ts = "1") => ({
    event_id: id,
    team_id: "T",
    event: { type: "app_mention", user: "M", channel: "C", ts, text },
});
const direct = (id: string, text: string) => ({
    event_id: id,
    team_id: "T",
    event: { type: "message", channel_type: "im", user: "M", channel: "DM", ts: id, text },
});
function linqSay(handle: (r: Request) => Promise<Response>) {
    let i = 0;
    return (value: string, parts?: object[]) =>
        handle(
            signed(
                {
                    event_type: "message.received",
                    event_id: "l" + ++i,
                    data: {
                        chat: { id: "chat" },
                        sender_handle: { handle: "+15550001111" },
                        parts: parts ?? [{ type: "text", value }],
                    },
                },
                "linq",
            ),
        );
}

it("verifies Slack, answers before the run ends and posts the reply once through send", async () => {
    const store = memoryStore();
    const model = scriptedModel(["one reply"]);
    const a = agent({ name: "support", instructions: "answer", model });
    const api = platform();
    api.fail(1);
    const runtime = createRuntime({
        agents: [a],
        store,
        authorize: () => true,
        channels: [slack({ token: "xoxb", secret, fetch: api.fetch, stream: false })],
    });
    const handle = handler(runtime, "slack", { agent: a, identify: async () => scope });
    const event = { type: "message", user: "M", channel: "C", ts: "1", text: "hello" };
    const message = { event_id: "1", team_id: "T", event };
    expect((await handle(signed(message, "slack", "1"))).status).toBe(401);
    expect((await handle(new Request(url))).status).toBe(401);
    expect(
        await (await handle(signed({ type: "url_verification", challenge: "abc" }))).json(),
    ).toEqual({ challenge: "abc" });
    // A channel message that doesn't address the app is recorded, not answered.
    await handle(signed(message));
    expect(model.requests).toHaveLength(0);
    expect(await (await handle(signed(mention("2", "answer")))).json()).toEqual({ ok: true });
    // Slack's retries of the same event start no second turn.
    expect((await handle(signed(mention("2", "answer")))).status).toBe(200);
    await vi.waitFor(async () => {
        const [run] = await runtime.for(scope).runs.list();
        expect(run?.status).toBe("done");
    });
    // The first send failed; the outbox keeps the reply and tries it again after a pause.
    await vi.waitFor(async () => expect(await store.outbox()).toEqual([]));
    expect(api.texts()).toEqual([]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 31_000);
    expect(await store.outbox()).toMatchObject([{ attempts: 1 }]);
    // A runtime starting on the same store sends what is left, once.
    const again = slack({ token: "xoxb", secret, fetch: api.fetch });
    createRuntime({ agents: [a], store, channels: [again] });
    createRuntime({ agents: [a], store, channels: [again] });
    await vi.waitFor(() => expect(api.texts()).toEqual(["one reply"]));
    vi.useRealTimers();
    expect(api.sent("chat.postMessage")[0]!.body).toMatchObject({
        channel: "C",
        thread_ts: "1",
        metadata: { event_type: "agentkit_send" },
    });
    expect(await runtime.for(scope).threads.get("slack:T:C:1")).toMatchObject({
        channel: "slack",
        audience: "shared",
    });
    expect(model.requests).toHaveLength(1);
    expect(await runtime.for(scope).threads.messages("slack:T:C:1")).toHaveLength(3);
});
it("keeps a run's messages in order when one fails", async () => {
    const store = memoryStore();
    const status = tool({
        name: "status",
        description: "Order status",
        effect: "read",
        input: z.object({}),
        output: z.object({ id: z.number() }),
        run: async () => ({ id: 7 }),
        show: widget({ name: "order", data: z.object({ id: z.number() }), text: "Order {id}" }),
    });
    const model = scriptedModel([[toolCall("status", {})], "It shipped."]);
    const a = agent({ name: "support", instructions: "answer", model, tools: [status] });
    const api = platform();
    api.fail(1);
    const runtime = createRuntime({
        agents: [a],
        store,
        authorize: () => true,
        channels: [slack({ token: "xoxb", secret, fetch: api.fetch, stream: false })],
    });
    await handler(runtime, "slack", { agent: a, identify: async () => scope })(
        signed(mention("o1", "where is it?")),
    );
    await vi.waitFor(async () => {
        const [run] = await runtime.for(scope).runs.list();
        expect(run?.status).toBe("done");
    });
    // The card failed, so the reply after it waits rather than going out first.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(api.texts()).toEqual([]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 31_000);
    createRuntime({
        agents: [a],
        store,
        channels: [slack({ token: "xoxb", secret, fetch: api.fetch })],
    });
    await vi.waitFor(() => expect(api.texts()).toEqual(["Order 7", "It shipped."]));
    vi.useRealTimers();
});
it("tells a person a fixed line when a run fails, never the provider's words", async () => {
    const leak = new ModelError("scripted", "Rate limit for org-SECRET reached", { status: 400 });
    const model = scriptedModel([leak]);
    const a = agent({ name: "support", instructions: "answer", model });
    const api = platform();
    const runtime = createRuntime({
        agents: [a],
        authorize: () => true,
        channels: [slack({ token: "xoxb", secret, fetch: api.fetch, stream: false })],
    });
    await handler(runtime, "slack", { agent: a, identify: async () => scope })(
        signed(mention("f1", "hello")),
    );
    await vi.waitFor(() => expect(api.texts()).toHaveLength(1));
    expect(api.texts()[0]).toBe("Something went wrong. Please try again.");
    expect(JSON.stringify(api.calls)).not.toContain("org-SECRET");
});
it("lets a retry through when the first attempt failed, and forgets receipts after three days", async () => {
    const store = memoryStore();
    const model = scriptedModel(["first", "second"]);
    const a = agent({ name: "support", instructions: "answer", model });
    const api = platform();
    const runtime = createRuntime({
        agents: [a],
        store,
        authorize: () => true,
        channels: [slack({ token: "xoxb", secret, fetch: api.fetch, stream: false })],
    });
    const handle = handler(runtime, "slack", { agent: a, identify: async () => scope });
    const message = mention("e", "hi");
    // A store hiccup isn't a refusal: Slack gets a 500, sends the event again, and it runs once.
    vi.spyOn(store, "open").mockRejectedValueOnce(new Error("reset"));
    expect((await handle(signed(message))).status).toBe(500);
    vi.mocked(store.open).mockRestore();
    expect((await handle(signed(message))).status).toBe(200);
    await vi.waitFor(() => expect(api.texts()).toEqual(["first"]));
    expect((await handle(signed(message))).status).toBe(200);
    expect(model.requests).toHaveLength(1);
    const receipts = () => store.read<Record<string, unknown>>(scope, "channel:receipts");
    expect(Object.keys((await receipts()) ?? {})).toHaveLength(1);
    vi.useFakeTimers({ now: Date.now() + 3 * 24 * 3_600_000 + 1, toFake: ["Date"] });
    try {
        const time = String(Math.floor(Date.now() / 1000));
        expect((await handle(signed(mention("f", "hi", "2"), "slack", time))).status).toBe(200);
        expect(Object.keys((await receipts()) ?? {})).toEqual([
            JSON.stringify(["slack", "T", "f"]),
        ]);
    } finally {
        vi.useRealTimers();
    }
});
it("needs the channel registered with the runtime", () => {
    const { runtime, agent } = demo();
    expect(() => handler(runtime, "slack", { agent, identify: async () => scope })).toThrow(
        "createRuntime({ channels })",
    );
    expect(() =>
        createRuntime({
            channels: [linq({ token: "t", secret }), linq({ token: "t", secret })],
        }),
    ).toThrow("Duplicate channel \"linq\"");
});
it("answers Linq YES for a send approval, and STOP, START, HELP and files", async () => {
    const api = platform();
    const { runtime, agent } = demo({
        channels: [linq({ token: "t", secret, fetch: api.fetch })],
    });
    const handle = handler(runtime, "linq", {
        agent,
        identify: async () => scope,
        replies: { help: "Text STOP to stop." },
    });
    const say = linqSay(handle);
    for (const word of ["STOP", "check", "HELP", "START", "help", "check 42"]) await say(word);
    await vi.waitFor(() => expect(api.texts().at(-1)).toContain("Reply YES to approve"));
    expect(api.texts().at(-1)).toContain("orders wants to use post.");
    expect(await optedOut(runtime, scope, "linq")).toBe(false);
    expect((await say("", [])).status).toBe(200);
    await say("YES");
    await vi.waitFor(() =>
        expect(api.texts()).toEqual([
            "You won't get more messages. Reply START to start again.",
            "Text STOP to stop.",
            "Messages are back on. Reply STOP to stop them.",
            "Text STOP to stop.",
            expect.stringContaining("Reply YES to approve or NO to decline."),
            "Sorry, I can't read that kind of message.",
            expect.stringContaining("Approved."),
            "Order 42 has shipped. Update posted.",
        ]),
    );
    expect(api.calls.every((c) => c.path.includes("/chats/chat/"))).toBe(true);
    // STOP ends any typing a run left showing.
    expect(api.calls[0]).toMatchObject({
        method: "DELETE",
        path: expect.stringMatching(/typing$/),
    });
    // Only the answers to STOP and HELP override Linq's own opt-out; START and other notices don't.
    const sends = api.calls.filter((c) => c.path.endsWith("/messages")).map((c) => c.body);
    expect(sends.map((b) => "override_optout" in b)).toEqual([
        true,
        true,
        false,
        true,
        false,
        false,
        false,
        false,
        false,
    ]);
});
it("won't send an opted-out person anything but the channel's own replies", async () => {
    const api = platform();
    const store = memoryStore();
    const model = scriptedModel(["a reply"]);
    const a = agent({ name: "support", instructions: "answer", model });
    const logged = vi.fn();
    const runtime = createRuntime({
        agents: [a],
        store,
        channels: [linq({ token: "t", secret, fetch: api.fetch })],
        logger: { warn: logged, error() {} },
    });
    const handle = handler(runtime, "linq", { agent: a, identify: async () => scope });
    await linqSay(handle)("hello");
    // The person opts out while the run is going.
    await store.update(scope, "channel:linq:consent", () => false);
    await vi.waitFor(() =>
        expect(logged).toHaveBeenCalledWith(
            expect.anything(),
            "Delivery refused by the channel; it is not tried again",
        ),
    );
    expect(api.texts()).toEqual([]);
    expect(await store.outbox()).toEqual([]);
});
it("checks web identity, invalid waits and cursors", async () => {
    const store = memoryStore();
    const { runtime, agent } = demo({ store });
    const handle = handler(runtime, "web", {
        agent,
        identify: async (r) => (r.headers.has("cookie") ? scope : null),
    });
    expect((await handle(new Request(url))).status).toBe(401);
    const headers = { cookie: "demo", "content-type": "application/json" };
    expect((await handle(new Request(url + "/events?run=id&after=-1", { headers }))).status).toBe(
        400,
    );
    const post = (body: string) =>
        handle(new Request(url + "/waits/id", { headers, method: "POST", body }));
    expect((await post("{\"verb\":\"unknown\"}")).status).toBe(400);
    expect((await post("{\"action\":\"unknown\"}")).status).toBe(400);
    expect((await post("{\"verb\":\"approve\"}")).status).toBe(404);
    // A failure that isn't the caller's is a 500, so a client knows to try again.
    vi.spyOn(store, "waits").mockRejectedValueOnce(new Error("connection reset"));
    const failed = await post("{\"verb\":\"approve\"}");
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "Something went wrong" });
});
it("streams parts, with waits as widgets, and replays only after the requested sequence", async () => {
    const { runtime, agent } = demo();
    const handle = handler(runtime, "web", { agent, identify: async () => scope });
    const response = await handle(
        new Request(url + "/messages", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                accept: "text/event-stream, application/json;q=0.5",
            },
            body: JSON.stringify({ text: "check 42", thread: "dm" }),
        }),
    );
    expect(response.headers.get("agentkit-thread")).toBe("dm");
    const stream = await response.text();
    expect(stream).toContain("\"type\":\"widget\",\"name\":\"approval\"");
    expect(stream).toContain("\"type\":\"status\"");
    expect(stream).not.toContain("\"type\":\"result\"");
    expect(stream).not.toContain("\"type\":\"call\"");
    const id = (await runtime.for(scope).runs.list())[0]!.id;
    const replay = await handle(new Request(url + "/events?run=" + id + "&after=1"));
    expect(await replay.text()).not.toContain("\"type\":\"start\"");
    const traced = handler(runtime, "web", { agent, identify: async () => scope, trace: true });
    expect(await (await traced(new Request(url + "/events?run=" + id))).text()).toContain(
        "\"type\":\"call\"",
    );
});
it("scopes a Slack approval to its conversation, edits the card when settled and tells a second click", async () => {
    const api = platform();
    const { runtime, agent } = demo({
        channels: [slack({ token: "xoxb", secret, fetch: api.fetch, stream: false })],
    });
    const handle = handler(runtime, "slack", { agent, identify: async () => scope });
    await handle(signed(direct("m", "check 42")));
    await vi.waitFor(() => expect(api.sent("chat.postMessage")).toHaveLength(1));
    const card = api.sent("chat.postMessage")[0]!.body;
    expect(JSON.stringify(card.blocks)).toContain("Ask for changes");
    const value = (await runtime.for(scope).waits.list())[0]!.id;
    const click = {
        type: "block_actions",
        team: { id: "T" },
        user: { id: "M" },
        trigger_id: "tr",
        channel: { id: "DM" },
        container: { channel_id: "DM", message_ts: "100.1" },
        actions: [{ action_id: "approve", value }],
    };
    // A click from another conversation is refused once and acknowledged, so Slack doesn't
    // retry it, and a retry of that same delivery changes nothing.
    const elsewhere = {
        ...click,
        trigger_id: "elsewhere",
        channel: { id: "DX" },
        container: { channel_id: "DX", message_ts: "100.1" },
    };
    const refused = await handle(signed(elsewhere));
    expect(refused.status).toBe(200);
    expect(await refused.json()).toEqual({ ok: false, error: "Event not accepted" });
    expect(await (await handle(signed(elsewhere))).json()).toEqual({ ok: true });
    expect((await runtime.for(scope).waits.list()).map((w) => w.id)).toEqual([value]);
    await handle(signed(click));
    await vi.waitFor(() => expect(api.texts()).toHaveLength(3));
    // The settled card replaces the approval card in place.
    expect(api.sent("chat.update")[0]!.body).toMatchObject({ ts: "100.1", channel: "DM" });
    expect(api.texts().at(-1)).toBe("Order 42 has shipped. Update posted.");
    await handle(signed({ ...click, trigger_id: "again" }));
    await vi.waitFor(() => expect(api.texts().at(-1)).toBe("That request was already answered."));
});
it("refuses identities with no user instead of widening to the workspace", async () => {
    const model = scriptedModel(["Maya's private reply"]);
    const a = agent({ name: "support", instructions: "answer", model });
    const runtime = createRuntime({
        agents: [a],
        channels: [slack({ token: "x", secret, fetch: platform().fetch })],
    });
    const run = runtime.for(scope).run(a, "hello", { thread: "dm" });
    await run.result;
    const actors: Actor[] = [
        JSON.parse("{ \"workspace\": \"work\" }"),
        { workspace: "work", user: "" },
    ];
    for (const actor of actors) {
        const chat = handler(runtime, "web", { agent: a.name, identify: async () => actor });
        const response = await chat(new Request(url + "/events?run=" + run.id));
        expect(response.status).toBe(401);
        expect(await response.text()).not.toContain("private reply");
        const hook = handler(runtime, "slack", { agent: a.name, identify: async () => actor });
        // Refused, and answered 200 so Slack doesn't retry or count a failed delivery.
        const refused = await hook(signed(mention("x", "hi", "9")));
        expect(refused.status).toBe(200);
        expect(await refused.json()).toEqual({ ok: false, error: "Unknown identity" });
    }
    expect(model.requests).toHaveLength(1);
});
it("rejects bad, missing and oversized webhook signatures and bodies", async () => {
    const { runtime, agent } = demo({
        channels: [
            slack({ token: "x", secret, fetch: platform().fetch }),
            linq({ token: "x", secret, fetch: platform().fetch }),
        ],
    });
    const options = { agent, identify: async () => scope };
    const handle = handler(runtime, "slack", options);
    const challenge = { type: "url_verification", challenge: "abc" };
    const forged = new Request(url, {
        method: "POST",
        headers: {
            "x-slack-request-timestamp": timestamp,
            "x-slack-signature": "v0=" + "0".repeat(64),
        },
        body: JSON.stringify(challenge),
    });
    expect((await handle(forged)).status).toBe(401);
    const blank = demo({ channels: [slack({ token: "x", secret: "" })] }).runtime;
    expect((await handler(blank, "slack", options)(signed(challenge))).status).toBe(401);
    expect((await handle(signed(challenge))).status).toBe(200);
    const huge = new Request(url, { method: "POST", body: "x".repeat(1_000_001) });
    expect((await handle(huge)).status).toBe(413);

    const hook = handler(runtime, "linq", options);
    const ping = { event_type: "other" };
    const rotated = signed(ping, "linq");
    const headers = new Headers(rotated.headers);
    headers.set("webhook-signature", "v1,bm90LXRoZS1rZXk= " + headers.get("webhook-signature"));
    const body = JSON.stringify(ping);
    expect((await hook(new Request(url, { method: "POST", headers, body }))).status).toBe(200);
    headers.set("webhook-signature", "v1,bm90LXRoZS1rZXk=");
    expect((await hook(new Request(url, { method: "POST", headers, body }))).status).toBe(401);
    headers.delete("webhook-id");
    expect((await hook(signed(ping, "linq").clone())).status).toBe(200);
    expect((await hook(new Request(url, { method: "POST", headers, body }))).status).toBe(401);

    const chat = handler(runtime, "web", options);
    const oversized = new Request(url + "/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ thread: "dm", text: "x".repeat(300_000) }),
    });
    expect((await chat(oversized)).status).toBe(413);
});
it("keeps each channel's threads to that channel, and lets a person carry theirs to the web", async () => {
    const api = platform();
    const model = scriptedModel(["sms reply", "web reply", "own reply", "api reply"]);
    const a = agent({ name: "support", instructions: "answer", model });
    const out: Delivery[] = [];
    const runtime = createRuntime({
        agents: [a],
        channels: [linq({ token: "t", secret, fetch: api.fetch })],
        async deliver(item) {
            out.push(item);
        },
    });
    await linqSay(handler(runtime, "linq", { agent: a, identify: async () => scope }))("hi");
    await vi.waitFor(() => expect(api.texts()).toEqual(["sms reply"]));
    const post = (thread: string, threads?: "own") =>
        handler(runtime, "web", {
            agent: a,
            identify: async () => scope,
            ...(threads ? { threads } : {}),
        })(
            new Request(url + "/messages", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ text: "say hi", thread }),
            }),
        );
    // A browser naming the SMS thread gets a web thread of the same name.
    expect(await (await post("linq:chat")).json()).toMatchObject({ thread: "linq:chat" });
    await vi.waitFor(() => expect(out).toHaveLength(1));
    expect(out[0]).toMatchObject({ thread: "web:linq:chat", channel: "web" });
    // With threads: "own" the page continues the SMS thread, and the reply comes back to it.
    const own = await post("linq:chat", "own");
    expect(await own.json()).toMatchObject({ result: { text: "own reply" } });
    await vi.waitFor(() => expect(out).toHaveLength(2));
    expect(out[1]).toMatchObject({
        thread: "linq:chat",
        channel: "web",
        place: { thread: "linq:chat" },
    });
    expect(api.texts()).toEqual(["sms reply"]);
    // A host's own call may continue the person's private SMS thread; the reply goes by SMS.
    const client = runtime.for(scope);
    await client.run(a, "and again", { thread: "linq:chat" }).result;
    await vi.waitFor(() => expect(api.texts()).toEqual(["sms reply", "api reply"]));
    // It can't start a thread under a channel's name.
    for (const thread of ["linq:other", "slack:T:C:1", "web:abc"]) {
        const run = client.run(a, "hi", { thread });
        expect(await run.result).toMatchObject({ status: "failed", code: "invalid_input" });
        await expect(client.threads.add(thread, { text: "hi" })).rejects.toThrow("belongs to");
    }
});
it.each([
    { origin: "slack", thread: "linq:chat", reason: "The thread belongs to the linq channel" },
    {
        origin: "linq",
        thread: "linq:unknown",
        reason: "The thread has no place on the linq channel",
    },
])(
    "refuses delivery without a matching stored destination for $origin on $thread",
    async ({ origin, thread, reason }) => {
        const store = memoryStore();
        const api = platform();
        const model = scriptedModel(["one", "two"]);
        const a = agent({ name: "support", instructions: "answer", model });
        const channels = [linq({ token: "t", secret, fetch: api.fetch })];
        const runtime = createRuntime({ agents: [a], store, channels });
        await linqSay(handler(runtime, "linq", { agent: a, identify: async () => scope }))("hi");
        await vi.waitFor(() => expect(api.texts()).toEqual(["one"]));
        const [first] = await runtime.for(scope).runs.list();
        const record = (await store.get(scope, first!.id))!;
        const forged = { ...record, id: crypto.randomUUID() as typeof record.id, version: 0 };
        forged.origin = origin;
        forged.thread = thread;
        const events = (await store.events(scope, record.id)).map((e) => ({
            ...e,
            run: forged.id,
        }));
        const done = events.find((e) => e.type === "done")!;
        expect(await store.save(forged, events, [done.seq])).toBe(true);
        const logged = vi.fn();
        createRuntime({ agents: [a], store, channels, logger: { warn() {}, error: logged } });
        await vi.waitFor(() =>
            expect(logged).toHaveBeenCalledWith(expect.anything(), "Delivery refused: " + reason),
        );
        expect(api.texts()).toEqual(["one"]);
    },
);
it("reads Linq keywords in any case with trailing punctuation, and keeps notices until sent", async () => {
    const store = memoryStore();
    const api = platform();
    api.fail(100);
    const { runtime, agent } = demo({
        store,
        channels: [linq({ token: "t", secret, fetch: api.fetch })],
    });
    const say = linqSay(handler(runtime, "linq", { agent, identify: async () => scope }));
    // The platform hears OK even though the reply couldn't go out yet.
    expect((await say(" Stop. ")).status).toBe(200);
    expect(await optedOut(runtime, scope, "linq")).toBe(true);
    for (const word of ["yes!", "optout", "Start", "REVOKE?"]) await say(word);
    expect(await optedOut(runtime, scope, "linq")).toBe(true);
    api.fail(0);
    // A runtime's sweep sends what is left once each notice is due again.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 31_000);
    createRuntime({ store, channels: [linq({ token: "t", secret, fetch: api.fetch })] });
    await vi.waitFor(() => expect(api.texts()).toHaveLength(5));
    vi.useRealTimers();
    const [stopped, started] = [
        "You won't get more messages. Reply START to start again.",
        "Messages are back on. Reply STOP to stop them.",
    ];
    expect(api.texts()).toEqual([stopped, started, stopped, started, stopped]);
});
it("tells deliver when a wait expires, so a card can stop asking", async () => {
    const out: Delivery[] = [];
    const store = memoryStore();
    const { runtime, agent } = demo({
        store,
        async deliver(item) {
            out.push(item);
        },
    });
    const client = runtime.for(scope);
    const run = client.run(agent, "check 42", { thread: "chat" });
    const wait = (await run.result).waits[0]!;
    await vi.waitFor(() => expect(out.map((d) => d.type)).toEqual(["wait"]));
    const record = (await store.get(scope, run.id))!;
    record.waits[0]!.expires = new Date(Date.now() - 1).toISOString();
    expect(await store.save(record)).toBe(true);
    expect((await client.approve(wait.id)).status).toBe("expired");
    await vi.waitFor(() => expect(out.map((d) => d.type)).toContain("settled"));
    expect(out.find((d) => d.type === "settled")).toMatchObject({
        status: "expired",
        wait: { id: wait.id },
    });
});
it("asks for a signed link for paying and deleting, and the link acts for that person only", async () => {
    const api = platform();
    const links = { url: "https://app.example/approve", secret: "a long enough secret" };
    const model = scriptedModel([[toolCall("refund", { amount: 5 })], "refunded"]);
    const refund = tool({
        name: "refund",
        description: "Refund",
        effect: "pay",
        input: z.object({ amount: z.number() }),
        async run() {
            return "ok";
        },
    });
    const a = agent({ name: "billing", instructions: "refund", model, tools: [refund] });
    const runtime = createRuntime({
        agents: [a],
        channels: [linq({ token: "t", secret, fetch: api.fetch })],
        approvalLinks: links,
    });
    const say = linqSay(handler(runtime, "linq", { agent: a, identify: async () => scope }));
    await say("refund me");
    await vi.waitFor(() => expect(api.texts()).toHaveLength(1));
    const [ask] = api.texts();
    expect(ask).toContain("Approve or decline here: https://app.example/approve#wait=");
    // YES by text isn't enough for a payment.
    await say("YES");
    await vi.waitFor(() =>
        expect(api.texts().at(-1)).toBe(
            "This request can't be approved by text. Use the link in it, or answer it in the app.",
        ),
    );
    const link = new URLSearchParams(new URL(/https:\S+/.exec(ask!)![0]).hash.slice(1));
    const wait = link.get("wait")!;
    const token = link.get("token")!;
    const page = handler(runtime, "web", { agent: a, identify: async () => null });
    const opened = await page(
        new Request(url + "/waits/" + wait, { headers: { "agentkit-link": token } }),
    );
    expect(await opened.json()).toMatchObject({ name: "approval", data: { tool: "refund" } });
    const bad = await page(
        new Request(url + "/waits/" + wait, { headers: { "agentkit-link": "x.y" } }),
    );
    expect(bad.status).toBe(401);
    // A token in the query string isn't read, so it never needs to be in a URL a server logs.
    const queried = await page(new Request(url + "/waits/" + wait + "?token=" + token));
    expect(queried.status).toBe(401);
    const approved = await page(
        new Request(url + "/waits/" + wait, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ verb: "approve", token }),
        }),
    );
    expect(await approved.json()).toMatchObject({ status: "approved" });
    await vi.waitFor(() => expect(api.texts().at(-1)).toBe("refunded"));
});
it("reads opt-out keywords on any channel that declares it, and keeps consent per channel", async () => {
    const store = memoryStore();
    const model = scriptedModel(["from slack", "from pager"]);
    const a = agent({ name: "support", instructions: "answer", model });
    const paged: string[] = [];
    const pager = channel<{ to: string }>({
        name: "pager",
        capabilities: {
            format: "plain",
            maxChars: 160,
            maxButtons: 0,
            layouts: false,
            edit: false,
            stream: false,
            receivesFiles: false,
            typing: false,
            optOut: true,
        },
        keywords: { stop: ["arret"], start: ["reprendre"], help: ["aide"] },
        verify: () => true,
        async parse(_request, body) {
            const { id, text } = z
                .object({ id: z.string(), text: z.string() })
                .parse(JSON.parse(body));
            return [
                {
                    type: "message",
                    id,
                    sender: "p1",
                    place: { to: "p1" },
                    audience: "private",
                    addressed: true,
                    text,
                },
            ];
        },
        thread: (place) => place.to,
        async send(message, _place, ctx) {
            if (ctx.optedOut && !message.keyword) throw new Error("sent after STOP");
            paged.push(message.text);
            return { ids: [String(paged.length)] };
        },
    });
    const api = platform();
    const runtime = createRuntime({
        agents: [a],
        store,
        authorize: () => true,
        channels: [pager, slack({ token: "x", secret, fetch: api.fetch, stream: false })],
    });
    const page = handler(runtime, "pager", { agent: a, identify: async () => scope });
    const say = (id: string, text: string) =>
        page(new Request(url, { method: "POST", body: JSON.stringify({ id, text }) }));
    await say("1", "Arret!");
    expect(await optedOut(runtime, scope, "pager")).toBe(true);
    expect(await optedOut(runtime, scope, "slack")).toBe(false);
    // "stop" isn't one of this channel's words, and an opted-out person's text starts nothing.
    await say("2", "stop");
    await say("3", "aide");
    await vi.waitFor(() =>
        expect(paged).toEqual([
            "You won't get more messages. Reply START to start again.",
            "Reply STOP to stop messages, START to start them again.",
        ]),
    );
    expect(model.requests).toHaveLength(0);
    // Slack has no opt-out: STOP there is a message to the agent, and the pager's STOP doesn't
    // silence it.
    const slackHandle = handler(runtime, "slack", { agent: a, identify: async () => scope });
    await slackHandle(signed(mention("s1", "stop")));
    await vi.waitFor(() => expect(api.texts()).toEqual(["from slack"]));
    expect(await optedOut(runtime, scope, "slack")).toBe(false);
    await say("4", "reprendre");
    expect(await optedOut(runtime, scope, "pager")).toBe(false);
    await say("5", "hello");
    await vi.waitFor(() => expect(paged.at(-1)).toBe("from pager"));
});
