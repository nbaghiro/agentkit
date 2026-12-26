import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import {
    agent,
    card,
    createRuntime,
    memoryStore,
    tool,
    widget,
    type Runtime,
    type Tool,
} from "@agentkit/sdk";
import { handler, slack, type SlackOptions } from "@agentkit/sdk/channels";
import { scriptedModel, toolCall, type Script } from "@agentkit/sdk/testing";
import {
    FakeSlackServer,
    type FakeSlackChannel,
    type FakeSlackMessage,
    type FakeSlackTeam,
    type FakeSlackUser,
} from "../support/slack-server.ts";
import { serveApp } from "../support/sdk-channels.ts";

let fake: FakeSlackServer;
let app: Awaited<ReturnType<typeof serveApp>>;
let team: FakeSlackTeam;
let maya: FakeSlackUser;
let lee: FakeSlackUser;
let general: FakeSlackChannel;
let ops: FakeSlackChannel;
let runtime: Runtime | undefined;

beforeAll(async () => {
    app = await serveApp();
    fake = await FakeSlackServer.start({
        subscriptions: ["app_mention", "message.channels", "message.im", "reaction_added"],
    });
});
afterAll(async () => {
    await runtime?.close();
    await fake.close();
    await app.close();
});
beforeEach(() => {
    fake.reset();
    fake.eventsUrl = app.url + "/slack";
    fake.interactivityUrl = app.url + "/slack";
    team = fake.addTeam("North");
    maya = fake.addUser(team.id, "Maya Chen");
    lee = fake.addUser(team.id, "Lee Park");
    general = fake.addChannel(team.id, "general", { members: [maya.id, lee.id] });
    ops = fake.addChannel(team.id, "ops", { members: [maya.id, lee.id] });
    const install = fake.install(team.id);
    fake.invite(general.id, install.botUserId);
    fake.invite(ops.id, install.botUserId);
});
afterEach(async () => {
    await runtime?.close();
    runtime = undefined;
});

const postUpdate = (effect: "write" | "pay", ran: string[]) =>
    tool({
        name: effect === "pay" ? "pay_invoice" : "post_update",
        description: "Act once a person approves",
        effect,
        input: z.object({ body: z.string() }),
        async run({ body }) {
            ran.push(body);
            return { done: true };
        },
    });
function boot(
    script: Script[],
    options: {
        stream?: SlackOptions["stream"];
        tools?: Tool[];
        widgets?: boolean;
        links?: boolean;
    } = {},
) {
    const model = scriptedModel(script);
    const helper = agent({
        name: "helper",
        instructions: "Help the team.",
        model,
        tools: options.tools ?? [],
    });
    runtime = createRuntime({
        agents: [helper],
        store: memoryStore(),
        authorize: () => true,
        channels: [
            slack({
                // The token for each workspace, as an app with several installs looks it up.
                token: (id) => fake.installFor(id)?.token ?? "",
                secret: fake.signingSecret,
                url: fake.apiUrl,
                ...(options.stream === undefined ? {} : { stream: options.stream }),
            }),
        ],
        ...(options.links
            ? { approvalLinks: { url: app.url + "/approve", secret: "a-link-secret-of-length" } }
            : {}),
    });
    app.mount(
        "/slack",
        handler(runtime, "slack", {
            agent: helper,
            identify: async ({ team: workspace, sender }) =>
                workspace ? { workspace, user: sender } : null,
        }),
    );
    return { model, runtime };
}
const thread = (channel: string, ts?: string) => `slack:${team.id}:${channel}:${ts ?? "dm"}`;
// What people said in the model's last request. In a shared thread each message names its
// author, as { from, text }.
const userTexts = (model: ReturnType<typeof scriptedModel>) =>
    (model.requests.at(-1)?.messages ?? [])
        .filter((m) => m.role === "user")
        .flatMap((m) => m.content)
        .flatMap((b) => (b.type === "text" ? [b.text] : []))
        .map((t) => {
            const said = z.object({ text: z.string() }).safeParse(safeJson(t));
            return said.success ? said.data.text : t;
        });
function safeJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}
// A reply can be streamed into a message after it is posted, so this reads the text as it is now.
const replied = (text: string) =>
    expect.poll(() => fake.posts().map((p) => p.text), { timeout: 5000 }).toContain(text);
const methods = () => fake.calls.map((c) => c.method);
const buttons = (post: FakeSlackMessage) =>
    post.blocks
        .filter((b) => b.type === "actions")
        .flatMap((b) => (b.elements as { text: { text: string } }[]).map((e) => e.text.text));
async function cardIn(channel: string) {
    return fake.waitForPost((p) => p.channel === channel && buttons(p).includes("Approve"));
}

it("starts a run from a mention and streams the reply natively, ending with the final text", async () => {
    const { model } = boot([
        {
            content: [
                { type: "text", text: "All " },
                { type: "text", text: "shipped." },
            ],
        },
    ]);
    const { ts, deliveries } = await fake.mention(maya.id, general.id, "status of order 42?");
    expect(deliveries.map((d) => d.status)).toEqual([200, 200]);
    await expect.poll(methods).toContain("chat.update");
    expect(methods()).toEqual([
        "chat.startStream",
        "chat.appendStream",
        "chat.appendStream",
        "chat.stopStream",
        "chat.update",
    ]);
    expect(fake.calls[0]!.params).toMatchObject({
        channel: general.id,
        thread_ts: ts,
        recipient_team_id: team.id,
        recipient_user_id: maya.id,
    });
    const [reply] = fake.posts(general.id);
    expect(reply).toMatchObject({
        threadTs: ts,
        chunks: ["All ", "shipped."],
        text: "All shipped.",
        streaming: false,
    });
    // The mention arrives as message and app_mention, and the model reads it once.
    expect(userTexts(model).filter((t) => t.includes("status of order 42?"))).toHaveLength(1);
});

it("posts then edits when streaming is off or Slack refuses it, and sends once with stream false", async () => {
    boot(["Edited in."], { stream: "edit" });
    await fake.mention(maya.id, general.id, "one");
    await expect.poll(methods).toContain("chat.update");
    expect(methods()).toEqual(["chat.postMessage", "chat.update"]);
    expect(fake.posts(general.id).map((p) => p.text)).toEqual(["Edited in."]);
    await runtime?.close();

    fake.calls.length = 0;
    boot(["Fell back."]);
    fake.failNext({ method: "chat.startStream", error: "not_allowed_token_type" });
    await fake.mention(maya.id, general.id, "two");
    await expect.poll(methods).toContain("chat.update");
    expect(methods()).toEqual(["chat.startStream", "chat.postMessage", "chat.update"]);
    expect(fake.posts(general.id).at(-1)?.text).toBe("Fell back.");
    await runtime?.close();

    fake.calls.length = 0;
    boot(["Once."], { stream: false });
    await fake.mention(maya.id, general.id, "three");
    await replied("Once.");
    expect(methods()).toEqual(["chat.postMessage"]);
});

it("keeps a DM in a private thread and answers in the DM", async () => {
    const { runtime } = boot(["Only you see this."]);
    await fake.dm(maya.id, "my payslip?");
    const dm = fake.imWith(maya.id);
    const reply = await fake.waitForPost(
        (p) => p.channel === dm.id && p.text === "Only you see this.",
    );
    expect(reply.threadTs).toBeNull();
    // A DM has no thread to stream into, so the reply is posted and edited.
    expect(methods()).not.toContain("chat.startStream");
    const client = runtime.for({ workspace: team.id, user: maya.id });
    expect(await client.threads.get(thread(dm.id))).toMatchObject({
        audience: "private",
        channel: "slack",
    });
    const other = runtime.for({ workspace: team.id, user: lee.id });
    expect(await other.threads.messages(thread(dm.id))).toEqual([]);
});

it("records a reaction to the app's reply inside a thread in that thread", async () => {
    boot(["Lunch is at noon."], { stream: false });
    const { ts } = await fake.mention(maya.id, general.id, "when is lunch?");
    await replied("Lunch is at noon.");
    const reply = fake.posts().find((p) => p.text === "Lunch is at noon.")!;
    expect(reply.threadTs).toBe(ts);
    await fake.react(lee.id, { channel: general.id, ts: reply.ts }, "thumbsup");
    const client = runtime!.for({ workspace: team.id, user: maya.id });
    await expect
        .poll(async () =>
            (await client.threads.messages(thread(general.id, ts))).map((m) => m.text),
        )
        .toContain("Reacted with :thumbsup:");
});

it("only records messages in a channel that don't address the app, and reactions to them", async () => {
    const { model, runtime } = boot([]);
    const { ts } = await fake.post(maya.id, general.id, "lunch at noon");
    await fake.react(lee.id, { channel: general.id, ts }, "tada");
    const client = runtime.for({ workspace: team.id, user: maya.id });
    const texts = (await client.threads.messages(thread(general.id, ts))).map((m) => m.text);
    expect(texts).toEqual(["lunch at noon", "Reacted with :tada:"]);
    expect(model.requests).toHaveLength(0);
    expect(fake.posts()).toEqual([]);
});

it("renders an approval as a Block Kit card and settles it from an Approve click", async () => {
    const ran: string[] = [];
    const { model } = boot(
        [[toolCall("post_update", { body: "Order 42 shipped." })], "Posted the update."],
        { tools: [postUpdate("write", ran)] },
    );
    const { ts } = await fake.mention(maya.id, general.id, "post the update");
    const posted = await cardIn(general.id);
    expect(posted.threadTs).toBe(ts);
    expect(buttons(posted)).toEqual(["Approve", "Decline", "Ask for changes"]);
    expect(posted.blocks[0]).toMatchObject({
        type: "section",
        text: { type: "mrkdwn", text: "helper wants to use post_update." },
    });
    expect(JSON.stringify(posted.blocks)).toContain("Order 42 shipped.");
    expect(ran).toEqual([]);
    const click = await fake.click(maya.id, posted, "Approve");
    expect(click.status).toBe(200);
    await replied("Posted the update.");
    expect(ran).toEqual(["Order 42 shipped."]);
    expect(model.requests).toHaveLength(2);
    await expect
        .poll(() => JSON.stringify(fake.messages(general.id).find((m) => m.ts === posted.ts)))
        .toContain("Approved.");
    const settled = fake.messages(general.id).find((m) => m.ts === posted.ts)!;
    expect(settled.edited).toBe(true);
    expect(buttons(settled)).toEqual([]);
});

it("lets a Slack button approve a pay wait, which a typed YES can't", async () => {
    const ran: string[] = [];
    boot([[toolCall("pay_invoice", { body: "INV-7" })], "Paid."], {
        tools: [postUpdate("pay", ran)],
        links: true,
    });
    await fake.mention(maya.id, general.id, "pay INV-7");
    const posted = await cardIn(general.id);
    // Everyone in the channel can read a message's text and blocks, so neither holds a signed
    // link that would let them approve as Maya.
    const stored = JSON.stringify(fake.messages(general.id).find((m) => m.ts === posted.ts));
    expect(stored).not.toContain("token");
    expect(stored).not.toContain("/approve");
    expect(posted.text).toBe("helper wants to use pay_invoice.");
    // Lee's click is refused; Maya's approves.
    const other = await fake.click(lee.id, posted, "Approve");
    expect(JSON.parse(other.body)).toMatchObject({ ok: false });
    expect(ran).toEqual([]);
    await fake.click(maya.id, posted, "Approve");
    await replied("Paid.");
    expect(ran).toEqual(["INV-7"]);
});

it("declines from the Ask for changes modal with the note", async () => {
    const ran: string[] = [];
    const { model } = boot([[toolCall("post_update", { body: "Draft" })], "I'll change it."], {
        tools: [postUpdate("write", ran)],
    });
    await fake.mention(maya.id, general.id, "post a draft");
    const posted = await cardIn(general.id);
    await fake.click(maya.id, posted, "Ask for changes");
    const [view] = fake.views;
    expect(view).toMatchObject({
        userId: maya.id,
        open: true,
        view: { title: { text: "Ask for changes" } },
    });
    const submitted = await fake.submitView(maya.id, view!.id, { note: "Say which order." });
    expect(submitted).toMatchObject({ status: 200, errors: null });
    await replied("I'll change it.");
    expect(ran).toEqual([]);
    expect(model.requests[1]?.messages.at(-1)?.content[0]).toMatchObject({
        type: "tool_result",
        is_error: true,
        content: "Say which order.",
    });
    await expect
        .poll(() => JSON.stringify(fake.messages(general.id).find((m) => m.ts === posted.ts)))
        .toContain("Declined.");
});

it("tells a second click that the request was already answered", async () => {
    const ran: string[] = [];
    boot([[toolCall("post_update", { body: "Once" })], "Done once."], {
        tools: [postUpdate("write", ran)],
    });
    await fake.mention(maya.id, general.id, "post once");
    const posted = await cardIn(general.id);
    const clicks = await Promise.all([
        fake.click(maya.id, posted, "Approve"),
        fake.click(maya.id, posted, "Approve"),
    ]);
    expect(clicks.map((c) => c.status)).toEqual([200, 200]);
    await replied("That request was already answered.");
    await replied("Done once.");
    expect(ran).toEqual(["Once"]);
});

it("refuses a click on a wait's card from another conversation", async () => {
    const ran: string[] = [];
    const { runtime } = boot([[toolCall("post_update", { body: "Here only" })], "Done."], {
        tools: [postUpdate("write", ran)],
    });
    await fake.mention(maya.id, general.id, "post it here");
    const posted = await cardIn(general.id);
    // The same buttons in another channel, as if the card had been posted there.
    const copy = await fetch(fake.apiUrl + "/chat.postMessage", {
        method: "POST",
        headers: {
            authorization: "Bearer " + fake.installFor(team.id)!.token,
            "content-type": "application/json",
        },
        body: JSON.stringify({ channel: ops.id, text: "copy", blocks: posted.blocks }),
    });
    const { ts } = (await copy.json()) as { ts: string };
    const click = await fake.click(maya.id, { channel: ops.id, ts }, "Approve");
    expect(click.status).toBe(200);
    expect(JSON.parse(click.body)).toEqual({ ok: false, error: "Event not accepted" });
    const client = runtime.for({ workspace: team.id, user: maya.id });
    expect((await client.waits.list()).map((w) => w.status)).toEqual(["open"]);
    expect(ran).toEqual([]);
});

it("escapes special mentions in model text, streamed and final", async () => {
    boot([
        {
            content: [
                { type: "text", text: "Heads up <!channel> " },
                { type: "text", text: "and <!here>." },
            ],
        },
    ]);
    await fake.mention(maya.id, general.id, "announce it");
    await expect.poll(methods).toContain("chat.update");
    const [reply] = fake.posts(general.id);
    for (const text of [reply!.text, ...(reply!.chunks ?? []), fake.calls.at(-1)!.params.text!]) {
        expect(text).not.toMatch(/<!(channel|here)>/);
    }
    expect(fake.calls.at(-1)!.params.text).toContain("&lt;!channel&gt;");
});

it("draws a custom widget and turns a button press into a message to the agent", async () => {
    const order = widget({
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
        effect: "read",
        input: z.object({ id: z.number() }),
        show: order,
        async run({ id }) {
            return { id, status: "shipped" };
        },
    });
    const { model } = boot([[toolCall("lookup", { id: 7 })], "Order 7 shipped.", "Cancelled."], {
        stream: false,
        tools: [lookup],
    });
    await fake.mention(maya.id, general.id, "order 7?");
    const drawn = await fake.waitForPost((p) => buttons(p).includes("Cancel order"));
    expect(JSON.stringify(drawn.blocks)).toContain("*Order 7*");
    await replied("Order 7 shipped.");
    await fake.click(maya.id, drawn, "Cancel order");
    await replied("Cancelled.");
    expect(userTexts(model)).toContain("Pressed \"Cancel order\"");
});

it("starts one run for a retried event, and refuses a bad signature with 401", async () => {
    const { model } = boot(["Just once."], { stream: false });
    const { deliveries } = await fake.mention(maya.id, general.id, "hello");
    const mention = deliveries.find((d) => d.type === "app_mention")!;
    await replied("Just once.");
    const retry = await fake.redeliver(mention.eventId!);
    expect(retry.status).toBe(200);
    await fake.idle();
    expect(model.requests).toHaveLength(1);
    expect(fake.posts(general.id)).toHaveLength(1);
    const body = JSON.stringify({ type: "event_callback", team_id: team.id, event_id: "Ev1" });
    expect((await fake.deliverRaw(body, "wrong_secret")).status).toBe(401);
    expect((await fake.deliverRaw(body, "stale")).status).toBe(401);
    expect((await fake.deliverRaw(body, "none")).status).toBe(401);
});
