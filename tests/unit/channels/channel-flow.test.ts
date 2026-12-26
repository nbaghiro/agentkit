import { createHmac } from "node:crypto";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { handler, linq, slack, web, type Receipt } from "../../../sdk/src/channels/channels.ts";
import { messagesOf } from "../../../sdk/src/providers/compatible.ts";
import { contentsOf } from "../../../sdk/src/providers/google.ts";
import { inputOf } from "../../../sdk/src/providers/responses.ts";
import {
    agent,
    askUser,
    card,
    createRuntime,
    memoryStore,
    tool,
    widget,
    type Delivery,
    type Message,
} from "../../../sdk/src/runtime.ts";
import { scriptedModel, toolCall } from "../../../sdk/src/testing.ts";

const scope = { workspace: "work", user: "maya" };
const url = "http://localhost";
const secret = Buffer.from("test signing secret").toString("base64");
const now = () => String(Math.floor(Date.now() / 1000));
function slackRequest(data: object) {
    const body = JSON.stringify(data);
    const time = now();
    return new Request(url, {
        method: "POST",
        headers: {
            "x-slack-request-timestamp": time,
            "x-slack-signature":
                "v0=" +
                createHmac("sha256", secret)
                    .update("v0:" + time + ":" + body)
                    .digest("hex"),
        },
        body,
    });
}
function linqRequest(data: object) {
    const body = JSON.stringify(data);
    const time = now();
    return new Request(url, {
        method: "POST",
        headers: {
            "webhook-id": "w",
            "webhook-timestamp": time,
            "webhook-signature":
                "v1," +
                createHmac("sha256", Buffer.from(secret, "base64"))
                    .update("w." + time + "." + body)
                    .digest("base64"),
        },
        body,
    });
}
type Call = { method: string; path: string; body: Record<string, unknown> };
function platform() {
    const calls: Call[] = [];
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
        const target = new URL(input instanceof Request ? input.url : input);
        if (target.hostname === "files") return new Response("image bytes");
        const raw = typeof init?.body === "string" ? init.body : "";
        const body: Record<string, unknown> = raw.startsWith("{")
            ? JSON.parse(raw)
            : Object.fromEntries(
                  [...new URLSearchParams(raw)].map(([k, v]) => [
                      k,
                      v.startsWith("[") || v.startsWith("{") ? JSON.parse(v) : v,
                  ]),
              );
        const path = target.pathname.replace(/^\/api\/partner\/v3/, "");
        calls.push({ method: init?.method ?? "GET", path, body });
        const n = String(calls.length);
        return Response.json({ ok: true, ts: "100." + n, message: { id: "m" + n } });
    };
    return { calls, fetch, paths: () => calls.map((c) => c.method + " " + c.path) };
}
let n = 0;
const sms = (text: string, parts?: object[]) =>
    linqRequest({
        event_type: "message.received",
        event_id: "e" + ++n,
        data: {
            chat: { id: "chat" },
            sender_handle: { handle: "+1555" },
            parts: parts ?? [{ type: "text", value: text }],
        },
    });
const mention = (text: string) => ({
    event_id: "s" + ++n,
    team_id: "T",
    event: { type: "app_mention", user: "U", channel: "C", ts: "1", text },
});
const identify = async () => scope;

it("streams a Slack reply natively, then edits it into the final reply", async () => {
    const api = platform();
    const model = scriptedModel(["Hello there"]);
    const a = agent({ name: "helper", instructions: "answer", model });
    const runtime = createRuntime({
        agents: [a],
        authorize: () => true,
        channels: [slack({ token: "x", secret, fetch: api.fetch })],
    });
    await handler(runtime, "slack", { agent: a, identify })(slackRequest(mention("hi")));
    await vi.waitFor(() => expect(api.paths()).toContain("POST /api/chat.update"));
    expect(api.paths()).toEqual([
        "POST /api/chat.startStream",
        "POST /api/chat.appendStream",
        "POST /api/chat.stopStream",
        "POST /api/chat.update",
    ]);
    expect(api.calls[0]!.body).toMatchObject({
        channel: "C",
        thread_ts: "1",
        recipient_team_id: "T",
        recipient_user_id: "U",
    });
    expect(api.calls.at(-1)!.body).toMatchObject({ text: "Hello there", ts: "100.1" });
});
it("doesn't let another runtime post the reply while the streamed message is still live", async () => {
    const api = platform();
    let open: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const gated = async (input: string | URL | Request, init?: RequestInit) => {
        const target = new URL(input instanceof Request ? input.url : input);
        if (target.pathname.endsWith("chat.stopStream")) await gate;
        return api.fetch(input, init);
    };
    const store = memoryStore();
    const a = agent({ name: "helper", instructions: "answer", model: scriptedModel(["Hello"]) });
    const runtime = createRuntime({
        agents: [a],
        store,
        authorize: () => true,
        channels: [slack({ token: "x", secret, fetch: gated })],
    });
    await handler(runtime, "slack", { agent: a, identify })(slackRequest(mention("hi")));
    await vi.waitFor(() => expect(api.paths()).toContain("POST /api/chat.appendStream"));
    // A second runtime on the same store sweeps now, while the stream is still being closed.
    const other = createRuntime({
        agents: [a],
        store,
        channels: [slack({ token: "x", secret, fetch: api.fetch })],
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(api.paths()).not.toContain("POST /api/chat.postMessage");
    open?.();
    await vi.waitFor(() => expect(api.paths()).toContain("POST /api/chat.update"));
    expect(api.paths()).not.toContain("POST /api/chat.postMessage");
    await other.close();
    await runtime.close();
});
it("posts an approval card after streamed text instead of editing the text away", async () => {
    const api = platform();
    const send = tool({
        name: "send_email",
        description: "Send",
        effect: "send",
        input: z.object({}),
        run: async () => "sent",
    });
    const model = scriptedModel([
        [{ type: "text", text: "I'll send it now." }, toolCall("send_email", {})],
    ]);
    const a = agent({ name: "helper", instructions: "answer", model, tools: [send] });
    const runtime = createRuntime({
        agents: [a],
        authorize: () => true,
        channels: [slack({ token: "x", secret, fetch: api.fetch, stream: "edit" })],
    });
    await handler(runtime, "slack", { agent: a, identify })(slackRequest(mention("send it")));
    await vi.waitFor(() =>
        expect(api.calls.filter((c) => c.path.endsWith("chat.postMessage"))).toHaveLength(2),
    );
    const posts = api.calls.filter((c) => c.path.endsWith("chat.postMessage"));
    expect(posts[0]!.body.text).toBe("I'll send it now.");
    expect(posts[1]!.body.text).toContain("wants to use send_email");
    expect(api.paths()).not.toContain("POST /api/chat.update");
});
it("shows Linq typing while a run goes", async () => {
    const api = platform();
    const a = agent({ name: "helper", instructions: "answer", model: scriptedModel(["hi"]) });
    const runtime = createRuntime({
        agents: [a],
        channels: [linq({ token: "t", secret, fetch: api.fetch })],
    });
    await handler(runtime, "linq", { agent: a, identify })(sms("hello"));
    await vi.waitFor(() => expect(api.paths()).toContain("POST /chats/chat/messages"));
    expect(api.paths()).toEqual([
        "POST /chats/chat/typing",
        "POST /chats/chat/messages",
        "DELETE /chats/chat/typing",
    ]);
});
it("gives beforeSend the channel, kind and place, and refuses a hold with no valid date", async () => {
    const api = platform();
    const store = memoryStore();
    const seen: unknown[] = [];
    const a = agent({ name: "helper", instructions: "answer", model: scriptedModel(["hi"]) });
    const runtime = createRuntime({
        agents: [a],
        store,
        channels: [linq({ token: "t", secret, fetch: api.fetch })],
        logger: { warn: () => undefined, error: () => undefined },
        beforeSend: async (message, _scope, place) => {
            seen.push({ channel: message.channel, kind: message.kind, place });
            return { holdUntil: new Date(Number.NaN) };
        },
    });
    await handler(runtime, "linq", { agent: a, identify })(sms("hello"));
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toEqual({ channel: "linq", kind: "reply", place: { chat: "chat" } });
    // The bad answer is a failed attempt, recorded and backed off like any other.
    await vi.waitFor(async () => {
        const [run] = await runtime.for(scope).runs.list({ status: "done" });
        expect(run).toBeDefined();
        expect(await store.outbox({ run: run!.id })).toMatchObject([{ attempts: 1, due: false }]);
    });
    expect(api.paths()).toEqual([]);
});
it("holds or drops replies with beforeSend", async () => {
    const api = platform();
    const store = memoryStore();
    const model = scriptedModel(["first", "second"]);
    const a = agent({ name: "helper", instructions: "answer", model });
    let decision: "send" | "drop" | { holdUntil: Date } = "drop";
    const runtime = createRuntime({
        agents: [a],
        store,
        channels: [linq({ token: "t", secret, fetch: api.fetch })],
        beforeSend: async (message) => (message.text ? decision : "send"),
    });
    const handle = handler(runtime, "linq", { agent: a, identify });
    await handle(sms("hello"));
    await vi.waitFor(async () => {
        const [run] = await runtime.for(scope).runs.list({ status: "done" });
        expect(run).toBeDefined();
        expect(await store.outbox()).toEqual([]);
    });
    // A reply beforeSend may hold or drop doesn't show typing either.
    expect(api.paths()).toEqual([]);
    decision = { holdUntil: new Date(Date.now() + 60_000) };
    await handle(sms("again"));
    await vi.waitFor(() => expect(model.requests).toHaveLength(2));
    await vi.waitFor(async () => {
        const [run] = await runtime.for(scope).runs.list({ status: "done" });
        expect(run).toBeDefined();
    });
    decision = "send";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 61_000);
    // A hold isn't a failed attempt.
    await vi.waitFor(async () => expect(await store.outbox()).toMatchObject([{ attempts: 0 }]));
    await runtime.close();
    createRuntime({
        agents: [a],
        store,
        channels: [linq({ token: "t", secret, fetch: api.fetch })],
    });
    await vi.waitFor(() => expect(api.paths()).toContain("POST /chats/chat/messages"));
    vi.useRealTimers();
    expect(
        api.calls.filter((c) => c.path.endsWith("/messages")).map((c) => c.body.message),
    ).toMatchObject([{ parts: [{ value: "second" }] }]);
});
it("shows a tool's widget and an agent's output as cards, with the text where there are no cards", async () => {
    const api = platform();
    const orderCard = widget({
        name: "order",
        data: z.object({ id: z.number(), status: z.string() }),
        text: "Order {id} is {status}.",
        layout: card({
            title: "Order {id}",
            fields: [["Status", "{status}"]],
            buttons: [{ label: "Cancel order", action: "cancel" }],
        }),
    });
    const lookup = tool({
        name: "lookup",
        description: "Look up an order",
        input: z.object({ id: z.number() }),
        effect: "read",
        show: orderCard,
        async run({ id }) {
            return { id, status: "shipped" };
        },
    });
    const summary = widget({ name: "summary", text: "{headline}" });
    const model = scriptedModel([
        [toolCall("lookup", { id: 7 })],
        "Order 7 has shipped.",
        "{\"headline\":\"All shipped\"}",
        "Cancelled.",
    ]);
    const helper = agent({ name: "helper", instructions: "answer", model, tools: [lookup] });
    const reporter = agent({
        name: "reporter",
        instructions: "report",
        model,
        output: z.object({ headline: z.string() }),
        show: summary,
    });
    const out: Delivery[] = [];
    const runtime = createRuntime({
        agents: [helper, reporter],
        authorize: () => true,
        channels: [slack({ token: "x", secret, fetch: api.fetch, stream: false })],
        async deliver(item) {
            out.push(item);
        },
    });
    const handle = handler(runtime, "slack", { agent: helper, identify });
    await handle(slackRequest(mention("where is order 7?")));
    await vi.waitFor(() => expect(api.calls).toHaveLength(2));
    const [shown, reply] = api.calls;
    expect(JSON.stringify(shown!.body.blocks)).toContain("Cancel order");
    expect(shown!.body.text).toBe("Order 7 is shipped.");
    expect(reply!.body.text).toBe("Order 7 has shipped.");
    // An agent that shows its output sends the widget, not the JSON.
    const run = runtime.for(scope).run(reporter, "report", { thread: "plain" });
    await run.result;
    await vi.waitFor(() => expect(out.map((d) => d.type)).toEqual(["widget", "reply"]));
    expect(out[0]).toMatchObject({ name: "summary", data: { headline: "All shipped" } });
    expect(out[1]).toMatchObject({ shown: true });
    // Pressing the card's button reaches the agent as the person's message.
    const press = {
        type: "block_actions",
        team: { id: "T" },
        user: { id: "U" },
        trigger_id: "press-1",
        channel: { id: "C" },
        message: { ts: "100.1", thread_ts: "1" },
        actions: [
            {
                action_id: "press:0",
                value: JSON.stringify({ w: "order", a: "cancel" }),
                text: { text: "Cancel order" },
            },
        ],
    };
    const body = "payload=" + encodeURIComponent(JSON.stringify(press));
    const time = now();
    const signedPress = (b: string) =>
        new Request(url, {
            method: "POST",
            headers: {
                "x-slack-request-timestamp": time,
                "x-slack-signature":
                    "v0=" +
                    createHmac("sha256", secret)
                        .update("v0:" + time + ":" + b)
                        .digest("hex"),
            },
            body: b,
        });
    expect(await (await handle(signedPress(body))).json()).toEqual({ ok: true });
    await vi.waitFor(() => expect(api.calls).toHaveLength(3));
    expect(JSON.stringify(model.requests.at(-1)!.messages)).toContain("Cancel order");
    // A button the widget doesn't declare is refused.
    const forged = JSON.stringify({
        ...press,
        trigger_id: "press-2",
        actions: [{ action_id: "press:0", value: JSON.stringify({ w: "order", a: "refund" }) }],
    });
    expect(
        await (await handle(signedPress("payload=" + encodeURIComponent(forged)))).json(),
    ).toEqual({
        ok: false,
        error: "Event not accepted",
    });
});
it("streams a tool's widget to the web page, and takes its button presses", async () => {
    const note = widget({
        name: "note",
        text: "{text}",
        layout: card({ text: "{text}", buttons: [{ label: "Thanks", action: "thanks" }] }),
    });
    const jot = tool({
        name: "jot",
        description: "Write a note",
        input: z.object({ text: z.string() }),
        effect: "read",
        show: note,
        async run({ text }) {
            return { text };
        },
    });
    const model = scriptedModel([[toolCall("jot", { text: "Milk" })], "Noted.", "You're welcome."]);
    const a = agent({ name: "helper", instructions: "answer", model, tools: [jot] });
    const runtime = createRuntime({ agents: [a], channels: [web()] });
    const page = handler(runtime, "web", { agent: a, identify });
    const post = (path: string, data: object) =>
        page(
            new Request(url + path, {
                method: "POST",
                headers: { "content-type": "application/json", accept: "text/event-stream" },
                body: JSON.stringify(data),
            }),
        );
    const stream = await (await post("/messages", { text: "note milk", thread: "t1" })).text();
    expect(stream).toContain("\"type\":\"widget\",\"name\":\"note\"");
    expect(stream).toContain("\"card\":{\"body\"");
    const pressed = await post("/actions", { thread: "t1", widget: "note", action: "thanks" });
    expect(await pressed.json()).toMatchObject({ thread: "t1" });
    await vi.waitFor(() => expect(model.requests).toHaveLength(3));
    expect(JSON.stringify(model.requests[2]!.messages)).toContain("Pressed \\\"Thanks\\\" on note");
    expect((await post("/actions", { thread: "t1", widget: "note", action: "nope" })).status).toBe(
        400,
    );
    expect(
        (await post("/actions", { thread: "t9", widget: "note", action: "thanks" })).status,
    ).toBe(400);
});
it("passes files a person sent to the model, or tells it what it can't read", async () => {
    const api = platform();
    const model = scriptedModel(["A receipt.", "Can't see it."], undefined, {
        capabilities: { input: ["text", "image"] },
    });
    const a = agent({ name: "helper", instructions: "answer", model });
    const runtime = createRuntime({
        agents: [a],
        channels: [linq({ token: "t", secret, fetch: api.fetch })],
    });
    const handle = handler(runtime, "linq", { agent: a, identify });
    await handle(
        sms("", [
            { type: "text", value: "what is this?" },
            {
                type: "media",
                url: "https://files/r.jpg",
                mime_type: "image/jpeg",
                filename: "r.jpg",
            },
        ]),
    );
    await vi.waitFor(() => expect(model.requests).toHaveLength(1));
    const blocks = model.requests[0]!.messages.at(-1)!.content;
    expect(blocks).toContainEqual({
        type: "file",
        name: "r.jpg",
        mime: "image/jpeg",
        url: "https://files/r.jpg",
        data: Buffer.from("image bytes").toString("base64"),
    });
    await handle(
        sms("", [{ type: "media", url: "https://files/a.zip", mime_type: "application/zip" }]),
    );
    await vi.waitFor(() => expect(model.requests).toHaveLength(2));
    expect(JSON.stringify(model.requests[1]!.messages)).toContain(
        "[attachment (application/zip) was sent, but this model can't read it]",
    );
    // History keeps a note of the file, not its bytes.
    const history = await runtime.for(scope).threads.messages("linq:chat");
    expect(history[0]).toMatchObject({ files: [{ name: "r.jpg" }] });
    // Run input takes files from your own code too, and checks them.
    const client = runtime.for(scope);
    expect(() =>
        client.run(a, { text: "", files: [{ name: "x", mime: "image/png", url: "ftp://x" }] }),
    ).toThrow("web addresses");
    expect(() => client.run(a, { text: " " })).toThrow("isn't empty");
});
it("reads a file once per run, and sends no empty text with a file alone", async () => {
    let reads = 0;
    const api = platform();
    const counting = async (input: string | URL | Request, init?: RequestInit) => {
        const target = new URL(input instanceof Request ? input.url : input);
        if (target.hostname === "files") reads += 1;
        return api.fetch(input, init);
    };
    const look = tool({
        name: "look",
        description: "Look",
        effect: "read",
        input: z.object({}),
        run: async () => "looked",
    });
    const model = scriptedModel([[toolCall("look", {})], "A receipt."], undefined, {
        capabilities: { input: ["text", "image"] },
    });
    const a = agent({ name: "helper", instructions: "answer", model, tools: [look] });
    const runtime = createRuntime({
        agents: [a],
        channels: [linq({ token: "t", secret, fetch: counting })],
    });
    await handler(runtime, "linq", { agent: a, identify })(
        sms("", [{ type: "media", url: "https://files/r.jpg", mime_type: "image/jpeg" }]),
    );
    await vi.waitFor(() => expect(model.requests).toHaveLength(2));
    expect(reads).toBe(1);
    const sent = model.requests[0]!.messages.at(-1)!.content;
    expect(sent.map((b) => b.type)).toEqual(["file"]);
    // A file too large to read is named to the model, and not fetched.
    reads = 0;
    await handler(runtime, "linq", { agent: a, identify })(
        sms("", [
            {
                type: "media",
                url: "https://files/big.jpg",
                mime_type: "image/jpeg",
                size_bytes: 50_000_000,
            },
        ]),
    );
    await vi.waitFor(() => expect(model.requests.length).toBeGreaterThan(2));
    expect(JSON.stringify(model.requests[2]!.messages)).toContain("is too large to read");
    expect(reads).toBe(0);
});
it("fetches a file from your own code only from a public https address", async () => {
    const fetched = vi.spyOn(globalThis, "fetch");
    const model = scriptedModel(["ok"], undefined, { capabilities: { input: ["text", "image"] } });
    const a = agent({ name: "helper", instructions: "answer", model });
    const runtime = createRuntime({ agents: [a] });
    for (const url of ["https://127.0.0.1/a.png", "https://[::1]/a.png", "https://10.0.0.8/a"])
        await runtime.for(scope).run(a, {
            text: "see",
            files: [{ name: "a.png", mime: "image/png", url }],
        }).result;
    expect(fetched).not.toHaveBeenCalled();
    expect(JSON.stringify(model.requests[0]!.messages)).toContain("couldn't be read");
    fetched.mockRestore();
});
it("maps file blocks for each model API", () => {
    const messages: Message[] = [
        {
            role: "user",
            content: [
                { type: "text", text: "see" },
                { type: "file", name: "a.png", mime: "image/png", data: "QQ==" },
                { type: "file", name: "b.pdf", mime: "application/pdf", data: "Qg==" },
                { type: "file", name: "c.txt", mime: "text/plain" },
            ],
        },
    ];
    expect(JSON.stringify(inputOf(messages, "openai:x"))).toContain(
        "\"type\":\"input_image\",\"image_url\":\"data:image/png;base64,QQ==\"",
    );
    expect(JSON.stringify(inputOf(messages, "openai:x"))).toContain("\"filename\":\"b.pdf\"");
    expect(JSON.stringify(contentsOf(messages, "google:x"))).toContain(
        "\"inlineData\":{\"mimeType\":\"image/png\",\"data\":\"QQ==\"}",
    );
    const chat = JSON.stringify(messagesOf("", messages, "x", {}));
    expect(chat).toContain("\"image_url\":{\"url\":\"data:image/png;base64,QQ==\"}");
    expect(chat).toContain("[c.txt (text/plain)]");
});
it("splits a burst at maxInput without stranding the next message", async () => {
    const api = platform();
    const model = scriptedModel(["first", "second", "last"]);
    const a = agent({ name: "helper", instructions: "answer", model });
    const runtime = createRuntime({
        agents: [a],
        maxInput: 5,
        channels: [linq({ token: "t", secret, fetch: api.fetch, batch: "30ms" })],
    });
    const handle = handler(runtime, "linq", { agent: a, identify });
    for (const text of ["abc", "def"]) expect((await handle(sms(text))).status).toBe(200);
    await vi.waitFor(() => expect(model.requests).toHaveLength(2));
    await handle(sms("g"));
    await vi.waitFor(() => expect(model.requests).toHaveLength(3));
    expect(model.requests.map((r) => r.messages.at(-1)?.content)).toMatchObject([
        [{ text: "abc" }],
        [{ text: "def" }],
        [{ text: "g" }],
    ]);
    await runtime.close();
});
it("continues to a valid sender after an unknown one in the same webhook", async () => {
    const api = platform();
    const channel = linq({ token: "t", secret, fetch: api.fetch });
    const model = scriptedModel(["OK"]);
    const a = agent({ name: "helper", instructions: "answer", model });
    const runtime = createRuntime({
        agents: [a],
        channels: [
            {
                ...channel,
                async parse(request, body) {
                    const events = await channel.parse(request, body);
                    if (events instanceof Response || events[0]?.type !== "message")
                        throw new Error("expected message");
                    return [{ ...events[0], id: "unknown", sender: "unknown" }, ...events];
                },
            },
        ],
    });
    const handle = handler(runtime, "linq", {
        agent: a,
        identify: async ({ sender }) => (sender === "unknown" ? null : scope),
    });
    expect((await handle(sms("go"))).status).toBe(200);
    await vi.waitFor(() => expect(model.requests).toHaveLength(1));
    await runtime.close();
});
it("reuses a saved run when the acknowledgement write fails", async () => {
    const api = platform();
    const store = memoryStore();
    const update = store.update.bind(store);
    let receipts = 0;
    store.update = async (actor, key, change) => {
        if (key === "channel:receipts" && ++receipts === 2) throw new Error("ack lost");
        return update(actor, key, change);
    };
    const model = scriptedModel(["ok", "duplicate"]);
    const a = agent({ name: "helper", instructions: "answer", model });
    const make = () =>
        createRuntime({
            agents: [a],
            store,
            channels: [linq({ token: "t", secret, fetch: api.fetch })],
        });
    const first = make();
    const request = sms("hi");
    const payload = (await request.clone().json()) as object;
    expect((await handler(first, "linq", { agent: a, identify })(request)).status).toBe(500);
    await vi.waitFor(() => expect(model.requests).toHaveLength(1));
    await first.close({ wait: "1s" });
    vi.useFakeTimers({ now: Date.now() + 61000, toFake: ["Date"] });
    const next = make();
    try {
        expect(
            (await handler(next, "linq", { agent: a, identify })(linqRequest(payload))).status,
        ).toBe(200);
        expect(await next.for(scope).runs.list()).toHaveLength(1);
        expect(model.requests).toHaveLength(1);
    } finally {
        vi.useRealTimers();
        await next.close();
    }
});
it("waits out a batch window so quick texts become one turn", async () => {
    const api = platform();
    const model = scriptedModel(["Got both."]);
    const a = agent({ name: "helper", instructions: "answer", model });
    const runtime = createRuntime({
        agents: [a],
        channels: [linq({ token: "t", secret, fetch: api.fetch, batch: "100ms" })],
    });
    const handle = handler(runtime, "linq", { agent: a, identify });
    await handle(sms("first"));
    await handle(sms("second"));
    expect(model.requests).toHaveLength(0);
    await vi.waitFor(() => expect(model.requests).toHaveLength(1));
    expect(JSON.stringify(model.requests[0]!.messages.at(-1))).toContain("first\\nsecond");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(model.requests).toHaveLength(1);
});
it("keeps batched texts through close and a failed start, for the next text to take", async () => {
    const api = platform();
    const store = memoryStore();
    const model = scriptedModel(["Got all three."]);
    const a = agent({ name: "helper", instructions: "answer", model });
    const make = () =>
        createRuntime({
            agents: [a],
            store,
            channels: [linq({ token: "t", secret, fetch: api.fetch, batch: "50ms" })],
        });
    const first = make();
    await handler(first, "linq", { agent: a, identify })(sms("one"));
    await first.close();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(model.requests).toHaveLength(0);
    expect(await store.read(scope, "channel:batch:linq:chat")).toMatchObject({ texts: ["one"] });
    // A turn that fails to start puts its texts back.
    const second = make();
    let broken = true;
    const agentFor = () => {
        if (broken) throw new Error("no agent");
        return a;
    };
    const handle = handler(second, "linq", { agent: agentFor, identify });
    await handle(sms("two"));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(model.requests).toHaveLength(0);
    broken = false;
    await handle(sms("three"));
    await vi.waitFor(() => expect(model.requests).toHaveLength(1));
    expect(JSON.stringify(model.requests[0]!.messages.at(-1))).toContain("one\\ntwo\\nthree");
    await second.close();
});
it("saves a message's run before answering the webhook, even behind a busy thread", async () => {
    let open: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const slow = tool({
        name: "slow",
        description: "Slow",
        effect: "read",
        input: z.object({}),
        run: async () => {
            await gate;
            return "done";
        },
    });
    const store = memoryStore();
    const model = scriptedModel([[toolCall("slow", {})], "First.", "Second."]);
    const a = agent({ name: "helper", instructions: "answer", model, tools: [slow] });
    const runtime = createRuntime({
        agents: [a],
        store,
        channels: [linq({ token: "t", secret, fetch: platform().fetch })],
    });
    const handle = handler(runtime, "linq", { agent: a, identify });
    await handle(sms("first"));
    await vi.waitFor(() => expect(model.requests).toHaveLength(1));
    expect((await handle(sms("second"))).status).toBe(200);
    // The second run is in the store already, so a restart now would still find it.
    expect(await runtime.for(scope).runs.list()).toHaveLength(2);
    open?.();
    await vi.waitFor(() => expect(model.requests).toHaveLength(3));
    await runtime.close();
});
it("hands receipts to your hook and records reactions", async () => {
    const receipts: Receipt[] = [];
    const api = platform();
    const a = agent({ name: "helper", instructions: "answer", model: scriptedModel(["hi"]) });
    const runtime = createRuntime({
        agents: [a],
        authorize: () => true,
        channels: [
            linq({ token: "t", secret, fetch: api.fetch }),
            slack({ token: "x", secret, fetch: api.fetch, stream: false }),
        ],
    });
    let failing = true;
    const handle = handler(runtime, "linq", {
        agent: a,
        identify,
        async receipt(r) {
            if (failing) throw new Error("db down");
            receipts.push(r);
        },
    });
    const receipt = linqRequest({
        event_type: "message.read",
        event_id: "r1",
        data: { id: "m1", idempotency_key: "run_1:3:0" },
    });
    expect((await handle(receipt.clone())).status).toBe(500);
    failing = false;
    expect((await handle(receipt)).status).toBe(200);
    expect(receipts).toEqual([{ channel: "linq", message: "m1", status: "read", key: "run_1:3" }]);
    const slackHandle = handler(runtime, "slack", { agent: a, identify });
    await slackHandle(slackRequest(mention("hello")));
    await vi.waitFor(() => expect(api.calls).toHaveLength(1));
    await slackHandle(
        slackRequest({
            team_id: "T",
            event_id: "react-1",
            event: {
                type: "reaction_added",
                user: "U",
                reaction: "tada",
                item: { type: "message", channel: "C", ts: "1" },
            },
        }),
    );
    const messages = await runtime.for(scope).threads.messages("slack:T:C:1");
    expect(messages.at(-1)).toMatchObject({ text: "Reacted with :tada:" });
});
it("shows a question's options as choices and answers it with a click or a text", async () => {
    const api = platform();
    const model = scriptedModel([
        [toolCall("ask_user", { question: "Which size?", options: ["Small", "Large"] })],
        "Large it is.",
        [toolCall("ask_user", { question: "Colour?" })],
        "Blue it is.",
    ]);
    const a = agent({ name: "helper", instructions: "answer", model, tools: [askUser] });
    const runtime = createRuntime({
        agents: [a],
        channels: [
            linq({ token: "t", secret, fetch: api.fetch }),
            slack({ token: "x", secret, fetch: api.fetch, stream: false }),
        ],
    });
    const handle = handler(runtime, "linq", { agent: a, identify });
    await handle(sms("order a shirt"));
    const sent = () => api.calls.filter((c) => c.path.endsWith("/messages"));
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    expect(JSON.stringify(sent()[0]!.body)).toContain("Which size? (Small, Large)");
    await handle(sms("Large"));
    await vi.waitFor(() => expect(model.requests).toHaveLength(2));
    expect(JSON.stringify(model.requests[1]!.messages)).toContain("Large");
    await handle(sms("and a hat"));
    await vi.waitFor(() => expect(model.requests).toHaveLength(3));
    await handle(sms("Blue"));
    await vi.waitFor(() => expect(model.requests).toHaveLength(4));
    expect(() => tool({ ...askUser })).not.toThrow();
});
it("reads a Linq file through a fresh link by its id once the webhook's link expires", async () => {
    const asked: string[] = [];
    const fetch = async (input: string | URL | Request) => {
        const target = new URL(input instanceof Request ? input.url : input);
        asked.push(target.pathname);
        if (target.pathname === "/expired.png") return new Response("gone", { status: 403 });
        if (target.pathname.endsWith("/attachments/f1"))
            return Response.json({ id: "f1", download_url: "https://files/fresh.png" });
        if (target.pathname === "/fresh.png") return new Response("fresh bytes");
        return Response.json({ message: { id: "m" + asked.length } });
    };
    const model = scriptedModel(["A receipt."], undefined, {
        capabilities: { input: ["text", "image"] },
    });
    const a = agent({ name: "helper", instructions: "answer", model });
    const runtime = createRuntime({
        agents: [a],
        channels: [linq({ token: "t", secret, fetch })],
    });
    await handler(runtime, "linq", { agent: a, identify })(
        sms("", [
            { type: "media", id: "f1", url: "https://files/expired.png", mime_type: "image/png" },
        ]),
    );
    await vi.waitFor(() => expect(model.requests).toHaveLength(1));
    expect(model.requests[0]!.messages.at(-1)!.content).toContainEqual(
        expect.objectContaining({ id: "f1", data: Buffer.from("fresh bytes").toString("base64") }),
    );
    expect(asked.filter((p) => !p.endsWith("/typing")).slice(0, 3)).toEqual([
        "/expired.png",
        "/api/partner/v3/attachments/f1",
        "/fresh.png",
    ]);
});
