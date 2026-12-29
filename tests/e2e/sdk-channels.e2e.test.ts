import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, onTestFinished, expect, it } from "vitest";
import { z } from "zod";
import {
    agent,
    memoryStore,
    person,
    card,
    widget,
    createRuntime,
    tool,
    type Agent,
    type Runtime,
    type RuntimeConfig,
    type Tool,
} from "@agentkit/sdk";
import { createChatSession } from "@agentkit/sdk/react";
import { openChat } from "../support/browser.ts";
import { channel, handler, linq, optedOut, slack, web } from "@agentkit/sdk/channels";
import { postgres } from "@agentkit/sdk/postgres";
import { anthropic } from "@agentkit/sdk/anthropic";
import { modelServer, type Exchange } from "../support/model-server.ts";
import { createWorker, temporal } from "@agentkit/sdk/temporal";
import { FakeLinqServer } from "../support/linq-server.ts";
import {
    FakeSlackServer,
    type FakeSlackChannel,
    type FakeSlackTeam,
    type FakeSlackUser,
} from "../support/slack-server.ts";
import { TEST_TEMPORAL_ADDRESS } from "../support/stack.ts";
import { serveApp } from "../support/sdk-channels.ts";

const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
const schema = "sdk_" + randomUUID().replaceAll("-", "");
const store = postgres({ pool, schema });
const MAYA_PHONE = "+15550100100";
const PAGER_SECRET = "pager-signing-secret";
let linqFake: FakeLinqServer;
let slackFake: FakeSlackServer;
let app: Awaited<ReturnType<typeof serveApp>>;
let team: FakeSlackTeam;
let mayaSlack: FakeSlackUser;
let general: FakeSlackChannel;
let maya: { workspace: string; user: string };
const runtimes: Runtime[] = [];

beforeAll(async () => {
    await store.migrate();
    await pool.query(
        `CREATE TABLE ${schema}.orders (actor text, id int, status text, changes int DEFAULT 0)`,
    );
    app = await serveApp();
    linqFake = await FakeLinqServer.start({ webhookUrl: app.url + "/linq" });
    slackFake = await FakeSlackServer.start();
});
afterAll(async () => {
    await Promise.all(runtimes.splice(0).map((r) => r.close()));
    await linqFake.close();
    await slackFake.close();
    await app.close();
    await store.close();
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
});
beforeEach(async () => {
    linqFake.reset();
    slackFake.reset();
    slackFake.eventsUrl = app.url + "/slack";
    slackFake.interactivityUrl = app.url + "/slack";
    team = slackFake.addTeam("North");
    mayaSlack = slackFake.addUser(team.id, "Maya Chen");
    general = slackFake.addChannel(team.id, "general", { members: [mayaSlack.id] });
    slackFake.invite(general.id, slackFake.install(team.id).botUserId);
    // One person, whichever channel she writes from.
    maya = { workspace: team.id, user: "maya-" + randomUUID().slice(0, 8) };
    await pool.query(`DELETE FROM "${schema}".sdk_outbox`);
});
afterEach(async () => {
    await Promise.all(runtimes.splice(0).map((r) => r.close()));
});

// A pager channel written against the Channel interface, with its own opt-out words.
const paged: { text: string; notice: boolean }[] = [];
function pagerSign(body: string) {
    return createHmac("sha256", PAGER_SECRET).update(body).digest("hex");
}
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
    keywords: { stop: ["halt"], start: ["resume"], help: ["what"] },
    verify(request, body) {
        const given = Buffer.from(request.headers.get("x-pager-signature") ?? "");
        const expected = Buffer.from(pagerSign(body));
        return given.length === expected.length && timingSafeEqual(given, expected);
    },
    async parse(_request, body) {
        const page = z.object({ id: z.string(), from: z.string(), text: z.string() });
        const { id, from, text } = page.parse(JSON.parse(body));
        return [
            {
                type: "message",
                id,
                sender: from,
                place: { to: from },
                audience: "private",
                addressed: true,
                text,
            },
        ];
    },
    thread: (place) => place.to,
    async send(message) {
        paged.push({ text: message.text, notice: message.kind === "notice" });
        return { ids: [String(paged.length)] };
    },
});
async function page(text: string) {
    const body = JSON.stringify({ id: randomUUID(), from: MAYA_PHONE, text });
    return fetch(app.url + "/pager", {
        method: "POST",
        headers: { "x-pager-signature": pagerSign(body) },
        body,
    });
}

async function boot(steps: Exchange[], extra: Partial<RuntimeConfig> = {}, tools?: Tool[]) {
    const name = "claude-sonnet-5-5";
    const api = await modelServer("anthropic", name, steps);
    onTestFinished(api.close);
    const model = anthropic(name, { apiKey: api.apiKey, baseURL: api.baseURL, maxRetries: 0 });
    const helper = agent({
        name: "helper",
        instructions: "Help.",
        model,
        tools: tools ?? [
            tool({
                name: "post_update",
                description: "Post once approved",
                effect: "write",
                input: z.object({ body: z.string() }),
                async run({ body }) {
                    return { posted: body };
                },
            }),
        ],
    });
    const runtime = createRuntime({
        agents: [helper],
        store,
        authorize: () => true,
        channels: channels(),
        ...extra,
    });
    runtimes.push(runtime);
    mount(runtime, helper);
    return { api, runtime, helper };
}
function channels() {
    return [
        linq({ token: linqFake.apiKey, secret: linqFake.webhookSecret, url: linqFake.baseUrl }),
        slack({
            token: (id) => slackFake.installFor(id)?.token ?? "",
            secret: slackFake.signingSecret,
            url: slackFake.apiUrl,
            stream: false,
        }),
        pager,
        web(),
    ];
}
function mount(runtime: Runtime, helper: Agent<string>) {
    const identify = async () => maya;
    app.mount("/linq", handler(runtime, "linq", { agent: helper, identify }));
    app.mount("/slack", handler(runtime, "slack", { agent: helper, identify }));
    app.mount("/pager", handler(runtime, "pager", { agent: helper, identify }));
    app.mount(
        "/web-own",
        handler(runtime, "web", {
            agent: helper,
            threads: "own",
            identify: async (r) => (r.headers.get("x-user") ? maya : null),
        }),
    );
    app.mount(
        "/web",
        handler(runtime, "web", {
            agent: helper,
            identify: async (r) => (r.headers.get("x-user") ? maya : null),
        }),
    );
}
const texts = () => linqFake.sendsTo(MAYA_PHONE).map((s) => s.text);
const pending = async () =>
    (
        await pool.query<{ attempts: number }>(`SELECT attempts FROM "${schema}".sdk_outbox`)
    ).rows.map((r) => r.attempts);
// Makes what the outbox holds due now, as if its retry time had come.
const due = () => pool.query(`UPDATE "${schema}".sdk_outbox SET next_at = now()`);
const posted = (text: string) =>
    expect.poll(() => slackFake.posts().map((p) => p.text), { timeout: 5000 }).toContain(text);
const webPost = (path: string, body: object) =>
    fetch(app.url + path, {
        method: "POST",
        headers: { "content-type": "application/json", "x-user": "maya" },
        body: JSON.stringify(body),
    });

it("tries a failed send again from the outbox and delivers it", async () => {
    const { runtime } = await boot([{ prompt: "hello", reply: "Retried and sent." }]);
    linqFake.failNextSends({ status: 503 });
    await linqFake.inbound(MAYA_PHONE, "hello");
    await expect.poll(pending).toEqual([1]);
    expect(texts()).toEqual([]);
    await runtime.close();
    await due();
    // A restarted runtime sweeps the outbox at once.
    await boot([]);
    await expect.poll(pending).toEqual([]);
    expect(texts()).toEqual(["Retried and sent."]);
});

it("drops or holds a reply with beforeSend, and never holds a notice", async () => {
    let decision: "send" | "drop" | { holdUntil: Date } = "drop";
    const decisions: string[] = [];
    const beforeSend = async () => {
        decisions.push(typeof decision === "string" ? decision : "hold");
        return decision;
    };
    const { runtime, api } = await boot(
        [
            { prompt: "first", reply: "Dropped." },
            { prompt: "second", reply: "Held." },
        ],
        { beforeSend },
    );
    await linqFake.inbound(MAYA_PHONE, "first");
    await expect.poll(() => decisions).toEqual(["drop"]);
    expect(api.requests).toHaveLength(1);
    await linqFake.inbound(MAYA_PHONE, "HELP");
    await expect.poll(texts).toEqual(["Reply STOP to stop messages, START to start them again."]);
    await expect.poll(pending).toEqual([]);
    decision = { holdUntil: new Date(Date.now() + 3_600_000) };
    await linqFake.inbound(MAYA_PHONE, "second");
    await expect.poll(() => decisions).toEqual(["drop", "hold"]);
    await expect
        .poll(
            async () =>
                (await pool.query(`SELECT 1 FROM "${schema}".sdk_outbox WHERE next_at > now()`))
                    .rowCount,
        )
        .toBe(1);
    // A hold isn't a failed attempt.
    await expect.poll(pending).toEqual([0]);
    await runtime.close();
    decision = "send";
    await due();
    await boot([], { beforeSend });
    await expect.poll(texts).toContain("Held.");
    await expect.poll(pending).toEqual([]);
    expect(decisions).toEqual(["drop", "hold", "send"]);
    expect(texts()).not.toContain("Dropped.");
});

it("keeps a Slack thread out of the web handler", async () => {
    const { runtime } = await boot([
        { prompt: "hello", reply: "In Slack." },
        { prompt: "from the page", forbid: ["In Slack."], reply: "On the page." },
        { prompt: "from the page", forbid: ["In Slack."], reply: "Also the page." },
    ]);
    const { ts } = await slackFake.mention(mayaSlack.id, general.id, "hello");
    await posted("In Slack.");
    const slackThread = `slack:${team.id}:${general.id}:${ts}`;
    const before = await runtime.for(maya).threads.messages(slackThread);
    for (const path of ["/web/messages", "/web-own/messages"]) {
        const answer = await webPost(path, { thread: slackThread, text: "from the page" });
        expect(answer.status).toBe(200);
    }
    expect(await runtime.for(maya).threads.messages(slackThread)).toEqual(before);
    expect((await runtime.for(maya).threads.get("web:" + slackThread))?.channel).toBe("web");
    expect(slackFake.posts().map((p) => p.text)).toEqual(["In Slack."]);
    const pressed = await webPost("/web/actions", {
        thread: slackThread,
        widget: "order",
        action: "cancel",
    });
    expect(pressed.status).toBe(400);
});

it("answers on the page when the page continues a person's SMS thread", async () => {
    const { runtime } = await boot([
        { prompt: "start by text", reply: "By text." },
        {
            prompt: "now on the page",
            check: (b) => expect(JSON.stringify(b.messages)).toContain("By text."),
            reply: "On the page.",
        },
    ]);
    await linqFake.inbound(MAYA_PHONE, "start by text");
    await expect.poll(texts).toEqual(["By text."]);
    const thread = "linq:" + linqFake.chatFor(MAYA_PHONE).id;
    const answer = await webPost("/web-own/messages", { thread, text: "now on the page" });
    expect(await answer.json()).toMatchObject({ thread, result: { text: "On the page." } });
    await expect.poll(pending).toEqual([]);
    expect(texts()).toEqual(["By text."]);
    const said = (await runtime.for(maya).threads.messages(thread)).map((m) => m.text);
    expect(said).toEqual(["start by text", "By text.", "now on the page", "On the page."]);
});

it("reads opt-out on any channel that declares it, per channel, and Slack ignores STOP", async () => {
    paged.length = 0;
    const { runtime, api } = await boot([
        { prompt: "STOP", reply: "Slack still hears you." },
        { prompt: "ping", reply: "Paged back." },
    ]);
    expect((await page("Halt.")).status).toBe(200);
    expect(await optedOut(runtime, maya, "pager")).toBe(true);
    await page("anyone there?");
    await page("what");
    await expect
        .poll(() => paged)
        .toEqual([
            { text: "You won't get more messages. Reply START to start again.", notice: true },
            { text: "Reply STOP to stop messages, START to start them again.", notice: true },
        ]);
    expect(api.requests).toHaveLength(0);
    await linqFake.inbound(MAYA_PHONE, "STOP");
    expect(await optedOut(runtime, maya, "linq")).toBe(true);
    // Neither opt-out silences Slack, which has none, so STOP there is a message.
    await slackFake.mention(mayaSlack.id, general.id, "STOP");
    await posted("Slack still hears you.");
    expect(await optedOut(runtime, maya, "slack")).toBe(false);
    await page("resume");
    await page("ping");
    await expect.poll(() => paged.at(-1)?.text).toBe("Paged back.");
    expect(await optedOut(runtime, maya, "linq")).toBe(true);
    const unsigned = await fetch(app.url + "/pager", { method: "POST", body: "{}" });
    expect(unsigned.status).toBe(401);
});

it("keeps a durable run's Slack approval across a restart and finishes it on Temporal", async () => {
    const taskQueue = schema + "-slack";
    const options = { address: TEST_TEMPORAL_ADDRESS, taskQueue };
    async function phase(step: Exchange, work: () => Promise<void>) {
        const client = temporal(options);
        const driver = temporal(options);
        const front = await boot([], { durable: client });
        const back = await boot([step], { durable: driver });
        // Webhooks reach the front runtime; the worker's runtime runs the model.
        mount(front.runtime, front.helper);
        const host = await createWorker(back.runtime);
        try {
            await host.worker.runUntil(work);
        } finally {
            await host.close();
            await front.runtime.close();
            await back.runtime.close();
            await client.close();
            await driver.close();
        }
    }
    let card = { channel: "", ts: "" };
    await phase(
        {
            prompt: "post it durably",
            reply: { id: "post1", name: "post_update", input: { body: "Durable" } },
        },
        async () => {
            await slackFake.mention(mayaSlack.id, general.id, "post it durably");
            const found = await slackFake.waitForPost(
                (p) => p.blocks.some((b) => b.type === "actions"),
                15_000,
            );
            card = { channel: found.channel, ts: found.ts };
        },
    );
    await phase(
        {
            result: { id: "post1", content: { posted: "Durable" } },
            reply: "Posted after the restart.",
        },
        async () => {
            const click = await slackFake.click(mayaSlack.id, card, "Approve");
            expect(click.status).toBe(200);
            await expect
                .poll(() => slackFake.posts().map((p) => p.text), { timeout: 15_000 })
                .toContain("Posted after the restart.");
            await expect
                .poll(() => JSON.stringify(slackFake.messages(card.channel)), { timeout: 15_000 })
                .toContain("Approved.");
        },
    );
});

it("checks consent again when STOP arrives while a reply is awaiting beforeSend", async () => {
    paged.length = 0;
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const { runtime } = await boot(
        [
            { prompt: "status", reply: "Private update" },
            { prompt: "check again", reply: "Fresh update" },
        ],
        {
            async beforeSend() {
                ready.resolve();
                await resume.promise;
                return "send" as const;
            },
        },
    );
    try {
        await page("status");
        await ready.promise;
        await page("halt");
        expect(await optedOut(runtime, maya, "pager")).toBe(true);
    } finally {
        resume.resolve();
    }
    await expect
        .poll(
            async () =>
                (await pool.query<{ dead: boolean }>(`SELECT dead FROM "${schema}".sdk_outbox`))
                    .rows,
        )
        .toEqual([{ dead: true }]);
    expect(paged.map((m) => m.notice)).toEqual([true]);
    await page("resume");
    await page("check again");
    await expect
        .poll(() => paged.filter((m) => !m.notice).map((m) => m.text))
        .toEqual(["Fresh update"]);
});

it("settles an older approval on the page when the event stream connects before the answer", async () => {
    const { runtime } = await boot([
        {
            prompt: "Post update",
            reply: { name: "post_update", id: "draft", input: { body: "Shipped" } },
        },
        { prompt: "Is the office open?", reply: "Yes." },
        { result: { id: "draft", content: { posted: "Shipped" } }, reply: "Update posted." },
    ]);
    const subscribed = Promise.withResolvers<void>();
    const chat = handler(runtime, "web", {
        agent: "helper",
        identify: async (req) => (req.headers.get("cookie") === "session=maya" ? maya : null),
    });
    app.mount("/web", async (req) => {
        const path = new URL(req.url).pathname;
        if (path.startsWith("/waits/")) await subscribed.promise;
        const response = await chat(req);
        if (path === "/events" && response.ok) subscribed.resolve();
        return response;
    });
    const { page, send, button, idle } = await openChat(app, { url: "/web" });
    const login = () =>
        page.context().addCookies([{ name: "session", value: "maya", url: app.url }]);
    await login();
    await send("Post update");
    await button("Approve").waitFor();
    const [wait] = await runtime.for(maya).waits.list();
    await send("Is the office open?");
    await page.getByText("Yes.", { exact: true }).waitFor();
    await idle();
    await button("Approve").click();
    await page.getByText("Update posted.", { exact: true }).waitFor();
    await idle();
    expect(await button("Approve").count()).toBe(0);
    expect(await runtime.for(maya).waits.list({ status: "approved" })).toContainEqual(
        expect.objectContaining({ id: wait!.id }),
    );
    expect(await runtime.for(maya).waits.list()).toEqual([]);
});

it.each(["memory", "postgres"])(
    "keeps SMS buttons on the same thread through a web handoff and explicit resume (%s)",
    async (backend) => {
        const model = "claude-sonnet-5-5";
        const api = await modelServer("anthropic", model, [
            { prompt: "Order status", reply: "In transit" },
            { prompt: "Show order", reply: { id: "lookup", name: "lookup", input: {} } },
            { result: { id: "lookup", content: { id: "42" } }, reply: "Found." },
            { prompt: "on order (42)", reply: "Arriving Tuesday." },
            {
                prompt: "Escalate",
                reply: {
                    id: "escalate",
                    name: "handoff",
                    input: { to: "support", note: "Customer wants a supervisor" },
                },
            },
            { prompt: "Back to tracking", reply: "Tracking resumed." },
        ]);
        onTestFinished(api.close);
        const order = widget({
            name: "order",
            data: z.object({ id: z.string() }),
            text: "Order {id}",
            layout: card({
                title: "Order {id}",
                buttons: [{ label: "Details", action: "details", value: "{id}" }],
            }),
        });
        const lookup = tool({
            name: "lookup",
            description: "Read order",
            effect: "read",
            show: order,
            input: z.object({}),
            async run() {
                return { id: "42" };
            },
        });
        const helper = agent({
            name: "shop",
            instructions: "Look up orders",
            tools: [lookup],
            handoffs: [person("support")],
            model: anthropic(model, { apiKey: api.apiKey, baseURL: api.baseURL, maxRetries: 0 }),
        });
        const runtime = createRuntime({
            agents: [helper],
            channels: channels(),
            store: backend === "memory" ? memoryStore() : store,
        });
        runtimes.push(runtime);
        mount(runtime, helper);
        await linqFake.inbound(MAYA_PHONE, "Order status");
        await expect.poll(texts).toEqual(["In transit"]);
        const thread = "linq:" + linqFake.chatFor(MAYA_PHONE).id;
        const { page, send, button, idle } = await openChat(app, {
            url: "/web-own",
            thread,
            headers: { "x-user": "maya" },
        });
        await send("Show order");
        await page.getByText("Order 42", { exact: true }).waitFor();
        await idle();
        expect(
            (await webPost("/web/actions", { thread, widget: "order", action: "details" })).status,
        ).toBe(400);
        await button("Details").click();
        await idle();
        await page.getByText("Arriving Tuesday.", { exact: true }).waitFor();
        expect((await runtime.for(maya).threads.messages(thread)).at(-1)?.text).toBe(
            "Arriving Tuesday.",
        );
        await send("Escalate");
        await button("Send").waitFor();
        const threads = runtime.for(maya).threads;
        expect((await threads.get(thread))?.handedOff).toBe("support");
        await send("Supervisor only");
        await button("Send").waitFor();
        await button("Details").click();
        await idle();
        expect((await threads.messages(thread)).slice(-2).map((m) => m.text)).toEqual([
            "Supervisor only",
            "Pressed \"Details\" on order (42)",
        ]);
        expect(api.requests).toHaveLength(5);
        expect(await threads.resume(thread)).toBe(true);
        expect(await threads.resume(thread)).toBe(false);
        await send("Back to tracking");
        await page.getByText("Tracking resumed.", { exact: true }).waitFor();
        await idle();
        expect((await threads.messages(thread)).at(-1)?.text).toBe("Tracking resumed.");
        await expect.poll(pending).toEqual([]);
        expect(texts()).toEqual(["In transit"]);
    },
);
it("records queued and subsequent web messages while a supervisor owns the conversation", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const teamLookup = tool({
        name: "find_team",
        description: "Find an available supervisor",
        effect: "read",
        input: z.object({}),
        async run() {
            started.resolve();
            await release.promise;
            return "support";
        },
    });
    const model = "claude-sonnet-5-5";
    const api = await modelServer("anthropic", model, [
        { prompt: "Get a supervisor", reply: { name: "find_team", id: "find", input: {} } },
        {
            result: { id: "find", content: "support" },
            reply: {
                name: "handoff",
                id: "transfer",
                input: { to: "support", note: "Take over this case" },
            },
        },
    ]);
    onTestFinished(api.close);
    const assistant = agent({
        name: "desk",
        instructions: "Route to the available team",
        model: anthropic(model, { apiKey: api.apiKey, baseURL: api.baseURL, maxRetries: 0 }),
        tools: [teamLookup],
        handoffs: [person("support")],
    });
    const runtime = createRuntime({ store, agents: [assistant], channels: [web()] });
    runtimes.push(runtime);
    app.mount("/web", handler(runtime, "web", { agent: assistant, identify: async () => maya }));
    const post = (text: string) => webPost("/web/messages", { text, thread: "case" });
    const first = post("Get a supervisor");
    await Promise.race([started.promise, first]);
    const second = post("Extra context");
    const client = runtime.for(maya);
    try {
        await expect.poll(() => client.runs.list({ thread: "web:case" })).toHaveLength(2);
    } finally {
        release.resolve();
    }
    for (const response of await Promise.all([first, second])) {
        expect(response.status).toBe(200);
        await response.json();
    }
    const last = await post("Another detail");
    expect(last.status).toBe(202);
    expect(await last.json()).toEqual({ thread: "case", recorded: true });
    expect((await client.threads.messages("web:case")).slice(-2).map((m) => m.text)).toEqual([
        "Extra context",
        "Another detail",
    ]);
    expect(await runtime.for({ ...maya, user: "other" }).threads.resume("web:case")).toBe(false);
    expect((await client.threads.get("web:case"))?.handedOff).toBe("support");
    expect(api.requests).toHaveLength(2);
});

it.each(["Approve", "Decline"])(
    "reviews an order cancellation from its Slack card and applies %s to the selected order",
    async (decision) => {
        await pool.query(
            `INSERT INTO ${schema}.orders (actor,id,status) VALUES ($1,7,'packing'),($1,8,'packing')`,
            [maya.user],
        );
        const orders = async () =>
            (
                await pool.query<{ id: number; status: string; changes: number }>(
                    `SELECT id,status,changes FROM ${schema}.orders WHERE actor=$1 ORDER BY id`,
                    [maya.user],
                )
            ).rows;
        const packing = (id: number) => ({ id, status: "packing", changes: 0 });
        const order = widget({
            name: "order",
            data: z.object({ id: z.number(), status: z.string() }),
            text: "Order {id} is {status}.",
            layout: card({
                title: "Order {id}",
                fields: [["Status", "{status}"]],
                buttons: [{ label: "Cancel order", action: "cancel", value: "{id}" }],
            }),
        });
        const input = z.object({ id: z.number().int() });
        const lookup = tool({
            name: "lookup",
            description: "Read order status",
            effect: "read",
            input,
            show: order,
            async run({ id }, ctx) {
                return (
                    await pool.query<{ id: number; status: string }>(
                        `SELECT id,status FROM ${schema}.orders WHERE actor=$1 AND id=$2`,
                        [ctx.user, id],
                    )
                ).rows[0]!;
            },
        });
        const cancel = tool({
            name: "cancel",
            description: "Cancel an order",
            effect: "write",
            input,
            async run({ id }, ctx) {
                const result = await pool.query(
                    `UPDATE ${schema}.orders SET status='cancelled',changes=changes+1 WHERE actor=$1 AND id=$2`,
                    [ctx.user, id],
                );
                return { cancelled: result.rowCount };
            },
        });
        const approved = decision === "Approve";
        const reply = approved ? "Order 7 cancelled." : "Order 7 kept.";
        await boot(
            [
                { prompt: "order 7?", reply: { name: "lookup", id: "find", input: { id: 7 } } },
                {
                    result: { id: "find", content: { id: 7, status: "packing" } },
                    reply: "Order 7 is packing.",
                },
                {
                    prompt: "Pressed \"Cancel order\" (7)",
                    reply: { name: "cancel", id: "cancel7", input: { id: 7 } },
                },
                {
                    result: approved
                        ? { id: "cancel7", content: { cancelled: 1 } }
                        : { id: "cancel7", error: true },
                    reply,
                },
            ],
            {},
            [lookup, cancel],
        );
        await slackFake.mention(mayaSlack.id, general.id, "order 7?");
        const withButton = (label: string) =>
            slackFake.waitForPost(
                (post) =>
                    post.channel === general.id &&
                    post.blocks.some(
                        (b) => b.type === "actions" && JSON.stringify(b).includes(label),
                    ),
            );
        const cardPost = await withButton("Cancel order");
        expect(JSON.stringify(cardPost.blocks)).toContain("*Order 7*");
        await posted("Order 7 is packing.");
        await slackFake.click(mayaSlack.id, cardPost, "Cancel order");
        const review = await withButton("Approve");
        expect(await orders()).toEqual([packing(7), packing(8)]);
        await slackFake.click(mayaSlack.id, review, decision);
        await posted(reply);
        expect(await orders()).toEqual([
            approved ? { id: 7, status: "cancelled", changes: 1 } : packing(7),
            packing(8),
        ]);
    },
);

it("keeps a headless support inbox in sync when another device declines and the operator switches cases", async () => {
    const { runtime } = await boot([
        {
            prompt: "Send an apology",
            reply: { id: "note", name: "post_update", input: { body: "Sorry for the delay" } },
        },
        {
            result: { id: "note", error: true, content: "Already contacted" },
            reply: "Draft discarded.",
        },
        {
            prompt: "How is the replacement?",
            forbid: ["Sorry for the delay", "Already contacted", "apology"],
            reply: "Replacement dispatched.",
        },
    ]);
    let signedIn = true;
    const options = {
        url: app.url + "/web",
        thread: "case-72",
        headers: () => ({ "x-user": signedIn ? "maya" : "" }),
    };
    const inbox = createChatSession(options);
    const states: string[] = [];
    const unsubscribe = inbox.subscribe(() => states.push(inbox.getState().status));
    await inbox.send("Send an apology");
    expect(inbox.getState().status).toBe("waiting");
    const owner = runtime.for(maya);
    const [wait] = await owner.waits.list({ thread: "web:case-72" });
    const otherDevice = await owner.decline(wait!.id, { reason: "Already contacted" });
    expect(otherDevice.status).toBe("declined");
    await inbox.answer(wait!.id, "approve");
    expect(inbox.getState().status).toBe("idle");
    expect(inbox.getState().items).toContainEqual(
        expect.objectContaining({
            name: "settled",
            data: expect.objectContaining({ status: "declined" }),
        }),
    );
    expect(inbox.getState().items).toContainEqual(
        expect.objectContaining({ text: "Draft discarded." }),
    );
    expect(await owner.waits.list({ status: "approved" })).toEqual([]);
    expect(states).toContain("streaming");
    inbox.configure({ ...options, thread: "case-83" });
    expect(inbox.getState().items).toEqual([]);
    signedIn = false;
    await inbox.send("Any news?");
    expect(inbox.getState().error?.message).toBe("Unauthorized");
    expect(await owner.threads.get("web:case-83")).toBeUndefined();
    signedIn = true;
    await inbox.send("How is the replacement?");
    expect(inbox.getState().result?.text).toBe("Replacement dispatched.");
    expect(inbox.getState().error).toBeUndefined();
    expect((await owner.threads.messages("web:case-83")).map((m) => m.text)).toEqual([
        "How is the replacement?",
        "Replacement dispatched.",
    ]);
    unsubscribe();
});
