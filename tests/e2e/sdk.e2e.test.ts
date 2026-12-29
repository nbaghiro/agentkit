import { randomUUID } from "node:crypto";
import { modelServer, type Exchange } from "../support/model-server.ts";
import { Pool } from "pg";
import { z } from "zod";
import { afterAll, afterEach, beforeEach, onTestFinished, expect, it } from "vitest";
import { openChat } from "../support/browser.ts";
import { chromium, firefox, webkit } from "playwright";
import { businessServer } from "../support/business-server.ts";
import { serveApp } from "../support/sdk-channels.ts";
import { handler, web } from "@agentkit/sdk/channels";
import {
    agent,
    askUser,
    block,
    change,
    createRuntime,
    plugin,
    tool,
    workflow,
    type Durable,
    type ModelProvider,
} from "@agentkit/sdk";
import { anthropic } from "@agentkit/sdk/anthropic";
import { postgres } from "@agentkit/sdk/postgres";
import { temporal, createWorker } from "@agentkit/sdk/temporal";
import { TEST_TEMPORAL_ADDRESS } from "../support/stack.ts";

let schema: string;
const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
const requester = { workspace: "north", user: "maya" };
const reviewer = { workspace: "north", user: "lee" };
async function assistantModel(steps: Parameters<typeof modelServer>[2]) {
    const name = "claude-sonnet-5-5";
    const api = await modelServer("anthropic", name, steps);
    onTestFinished(api.close);
    return anthropic(name, { apiKey: api.apiKey, baseURL: api.baseURL, maxRetries: 0 });
}

beforeEach(async () => {
    schema = "sdk_" + randomUUID().replaceAll("-", "");
    await postgres({ pool, schema }).migrate();
    await pool.query(`CREATE TABLE ${schema}.orders (workspace text, id integer, status text);
        INSERT INTO ${schema}.orders VALUES ('south',42,'private'), ('north',42,'shipped');
        CREATE TABLE ${schema}.posts (call_id text, actor text, body text)`);
});
afterEach(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
});
afterAll(async () => {
    await pool.end();
});

function boot(model: ModelProvider, durable?: Durable) {
    const dispatch = agent({
        name: "dispatch",
        instructions: "Check orders and send updates.",
        model: "fast",
        guardrails: { tools: { post_update: { approvers: "reviewers" } } },
        tools: [
            tool({
                name: "lookup_order",
                description: "Read order status",
                effect: "read",
                input: z.object({ id: z.number().int() }),
                async run({ id }, ctx) {
                    const order = (
                        await pool.query<{ status: string }>(
                            `SELECT status FROM ${schema}.orders WHERE workspace=$1 AND id=$2`,
                            [ctx.workspace, id],
                        )
                    ).rows[0];
                    if (!order) throw new Error("Order missing");
                    return { ...order, internal: "dispatch-only" };
                },
                toModel: (row) => ({ status: row.status }),
            }),
            tool({
                name: "post_update",
                description: "Post the approved update",
                effect: "send",
                input: z.object({ body: z.string() }),
                async run({ body }, ctx) {
                    await pool.query(`INSERT INTO ${schema}.posts VALUES ($1,$2,$3)`, [
                        ctx.callId,
                        ctx.user,
                        body,
                    ]);
                    return { posted: true };
                },
            }),
        ],
    });
    const runtime = createRuntime({
        agents: [dispatch],
        ...(durable ? { durable } : {}),
        models: { fast: model },
        store: postgres({ pool, schema }),
        approvers: async (label, scope) =>
            label === "reviewers" && scope.workspace === "north" ? ["lee", "maya"] : [],
    });
    onTestFinished(() => runtime.close());
    return runtime;
}

function orderModel(status: string) {
    const forbid = ["dispatch-only", "private", "internal"];
    return assistantModel([
        {
            prompt: "Check order 42",
            system: "Check orders and send updates.",
            tools: ["lookup_order", "post_update"],
            forbid,
            check: (body) =>
                expect(body.tools).toContainEqual(
                    expect.objectContaining({
                        name: "lookup_order",
                        input_schema: expect.objectContaining({
                            properties: expect.objectContaining({
                                id: expect.objectContaining({ type: "integer" }),
                            }),
                        }),
                    }),
                ),
            reply: { name: "lookup_order", id: "lookup", input: { id: 42 } },
        },
        {
            result: { id: "lookup", content: { status } },
            forbid,
            reply(result) {
                const order = z.object({ status: z.string() }).parse(JSON.parse(result));
                return {
                    name: "post_update",
                    id: "post",
                    input: { body: "Order 42 " + order.status + "." },
                };
            },
        },
        {
            result: { id: "post", content: { posted: true } },
            forbid,
            reply: "Update posted.",
        },
    ]);
}

it("executes the same order flow with separate Temporal and web runtimes", async () => {
    const name = "Check order 42 and post an update";
    const config = { address: TEST_TEMPORAL_ADDRESS, taskQueue: schema };
    const worker = temporal(config);
    const webDriver = temporal(config);
    const model = await orderModel("shipped");
    const front = boot(await assistantModel([]), webDriver);
    const back = boot(model, worker);
    const host = await createWorker(back);
    try {
        await host.worker.runUntil(async () => {
            const client = front.for(requester);
            const run = client.run("dispatch", name, { thread: "orders" });
            const wait = (await run.result).waits[0]!;
            expect(wait.input).toEqual({ body: "Order 42 shipped." });
            expect((await pool.query(`SELECT * FROM ${schema}.posts`)).rows).toEqual([]);
            await front.for(reviewer).approve(wait.id);
            expect((await client.runs.get(run.id))?.result).toMatchObject({
                text: "Update posted.",
                usage: { input: 24, output: 15 },
            });
            expect((await pool.query(`SELECT * FROM ${schema}.posts`)).rows).toEqual([
                { call_id: wait.callId, actor: "maya", body: "Order 42 shipped." },
            ]);
            expect((await client.threads.messages("orders")).at(-1)?.text).toBe("Update posted.");
        });
    } finally {
        await host.close();
        await Promise.all([front.close(), back.close()]);
        await Promise.all([worker.close(), webDriver.close()]);
    }
});

for (const status of ["shipped", "delayed"]) {
    it(
        "looks up order 42 (" +
            status +
            "), persists a wait, races two fresh runtimes and posts once as Maya",
        async () => {
            await pool.query(
                `UPDATE ${schema}.orders SET status=$1 WHERE workspace='north' AND id=42`,
                [status],
            );
            const draft = "Order 42 " + status + ".";
            const model = await orderModel(status);
            const runtime = boot(model);
            const maya = runtime.for(requester);
            const run = maya.run("dispatch", "Check order 42 and post an update", {
                thread: "orders",
            });
            const events = [];
            for await (const e of run) events.push(e);
            const result = await run.result;
            expect(result.status).toBe("waiting");
            expect(events.at(-1)?.type).toBe("wait");
            const wait = result.waits[0]!;
            expect(wait).toMatchObject({
                askedBy: "maya",
                approvers: "reviewers",
                input: { body: draft },
            });
            expect((await pool.query(`SELECT * FROM ${schema}.posts`)).rows).toEqual([]);
            await expect(maya.approve(wait.id)).rejects.toThrow("unavailable");
            const wrong = runtime.for({ ...reviewer, workspace: "south" });
            expect(await wrong.waits.list()).toEqual([]);
            await expect(wrong.approve(wait.id)).rejects.toThrow("unavailable");
            expect(await wrong.runs.events(run.id)).toEqual([]);
            await runtime.close();
            const lee = boot(model).for(reviewer);
            expect(await lee.waits.list()).toEqual([wait]);
            const replies = await Promise.allSettled([
                lee.approve(wait.id),
                boot(model).for(reviewer).approve(wait.id),
            ]);
            // The second approver hears that the request was already answered.
            const statuses = replies.map((r) =>
                r.status === "fulfilled" ? r.value.status : "rejected",
            );
            expect(statuses.sort()).toEqual(["already", "approved"]);
            expect(await lee.runs.get(run.id)).toBeUndefined();
            expect(await lee.waits.list()).toEqual([]);
            const restored = boot(model).for(requester);
            expect(await restored.runs.get(run.id)).toMatchObject({
                status: "done",
                result: { text: "Update posted." },
            });
            expect((await pool.query(`SELECT * FROM ${schema}.posts`)).rows).toEqual([
                { call_id: wait.callId, actor: "maya", body: draft },
            ]);
            const replay = await restored.runs.events(run.id, { after: events.length });
            expect(replay[0]).toMatchObject({
                type: "wait",
                wait: { status: "approved", answer: { by: "lee" } },
            });
            expect(replay.at(-1)?.type).toBe("done");
            expect([...events, ...replay].map((e) => e.seq)).toEqual(
                Array.from({ length: events.length + replay.length }, (_, i) => i + 1),
            );
            expect(await restored.usage()).toMatchObject({ input: 24, output: 15 });
            expect((await restored.threads.messages("orders")).at(-1)?.text).toBe("Update posted.");
        },
    );
}

it("lets a reviewer decline and returns the reason to the original conversation", async () => {
    const model = await assistantModel([
        {
            prompt: "Send a second update",
            reply: { id: "post2", name: "post_update", input: { body: "Do not send" } },
        },
        {
            result: { id: "post2", error: true, content: "Wrong recipient" },
            reply: "Held for review.",
        },
    ]);
    const client = boot(model).for(requester);
    const run = client.run("dispatch", "Send a second update");
    const wait = (await run.result).waits[0]!;
    const finance = boot(model).for(reviewer);
    await finance.decline(wait.id, { reason: "Wrong recipient" });
    expect(
        (await pool.query(`SELECT * FROM ${schema}.posts WHERE body='Do not send'`)).rows,
    ).toEqual([]);
    expect((await client.runs.get(run.id))?.result?.text).toBe("Held for review.");
    expect(JSON.stringify(await client.runs.events(run.id))).toContain("Wrong recipient");
    await finance.erase();
    expect(JSON.stringify(await client.runs.events(run.id))).not.toContain("Wrong recipient");
});

it("resumes an order workflow after restart without reading a changed order twice", async () => {
    const order = workflow({
        name: "review-order",
        input: z.object({ id: z.number() }),
        async run(ctx, { id }) {
            const row = await ctx.step("read-order", async () => {
                const { rows } = await pool.query<{ status: string }>(
                    `SELECT status FROM ${schema}.orders WHERE workspace=$1 AND id=$2`,
                    [ctx.workspace, id],
                );
                return rows[0]!.status;
            });
            const decision = await ctx.approval("review-status", { show: { id, status: row } });
            if (!decision.approved) return "declined";
            return ctx.step("save-review", async () => {
                const { rows } = await pool.query<{ body: string }>(
                    `INSERT INTO ${schema}.posts VALUES ($1,$2,$3) RETURNING body`,
                    [ctx.id(), ctx.user, row],
                );
                return rows[0]!.body;
            });
        },
    });
    const open = () =>
        createRuntime({ workflows: [order], scope: requester, store: postgres({ pool, schema }) });
    await pool.query(`INSERT INTO ${schema}.orders VALUES ('north',91,'in transit')`);
    const run = open().run(order, { id: 91 });
    const wait = (await run.result).waits[0]!;
    await pool.query(`UPDATE ${schema}.orders SET status='delivered' WHERE id=91`);
    await open().approve(wait.id);
    expect((await open().runs.get(run.id))?.result).toMatchObject({
        status: "done",
        output: "in transit",
    });
    expect(
        (
            await pool.query<{ actor: string }>(
                `SELECT actor FROM ${schema}.posts WHERE body='in transit'`,
            )
        ).rows,
    ).toEqual([{ actor: "maya" }]);
});

for (const browserType of [chromium, firefox, webkit]) {
    it.each(["Approve", "Decline"])(
        browserType.name() + " recovers interrupted React chat and honors %s",
        async (decision) => {
            const authorized = decision === "Approve";
            const confirmation = authorized ? "Published." : "Kept as a draft.";
            const post = tool({
                name: "post",
                description: "Publish an update",
                input: z.object({ body: z.string() }),
                effect: "send",
                async run({ body }, ctx) {
                    await pool.query(`INSERT INTO ${schema}.posts VALUES ($1,$2,$3)`, [
                        ctx.callId,
                        ctx.user,
                        body,
                    ]);
                    return { published: true };
                },
            });
            const writer = agent({
                name: "writer",
                tools: [post],
                instructions: "Draft and publish updates",
                model: await assistantModel([
                    { prompt: "Draft a release update", reply: "Release ready." },
                    {
                        prompt: "Publish that",
                        check: (b) =>
                            expect(JSON.stringify(b.messages)).toContain("Release ready."),
                        reply: { id: "publish", name: "post", input: { body: "Release ready." } },
                    },
                    {
                        result: authorized
                            ? { id: "publish", content: { published: true } }
                            : { id: "publish", error: true },
                        reply: confirmation,
                    },
                ]),
            });
            const runtime = createRuntime({
                agents: [writer],
                store: postgres({ pool, schema }),
                channels: [web()],
            });
            const chat = handler(runtime, "web", {
                agent: writer,
                identify: async () => ({ ...requester, user: "editor" }),
            });
            const app = await serveApp();
            let interrupted = false;
            const resumes: string[] = [];
            app.mount("/chat", async (req) => {
                const url = new URL(req.url);
                if (url.pathname === "/events") resumes.push(url.search);
                const response = await chat(req);
                if (interrupted || url.pathname !== "/messages" || !response.body) return response;
                const stream = response.body.pipeThrough(
                    new TransformStream<Uint8Array, Uint8Array>({
                        transform(chunk, controller) {
                            controller.enqueue(chunk);
                            if (new TextDecoder().decode(chunk).includes(`"type":"text"`)) {
                                interrupted = true;
                                controller.terminate();
                            }
                        },
                    }),
                );
                return new Response(stream, { headers: response.headers });
            });
            const posts = async () =>
                (
                    await pool.query<{ body: string }>(
                        `SELECT body FROM ${schema}.posts WHERE actor='editor'`,
                    )
                ).rows;
            onTestFinished(() => runtime.close());
            onTestFinished(() => app.close());
            const { page, input } = await openChat(app, { engine: browserType });
            await input.fill("Draft a release update");
            await input.press("Enter");
            await page.getByRole("button", { name: "Send" }).waitFor();
            await expect.poll(() => resumes.length).toBe(1);
            expect(interrupted).toBe(true);
            await page.getByText("Release ready.", { exact: true }).waitFor();
            await input.fill("Publish that");
            await input.press("Enter");
            const review = page.getByRole("button", { name: decision, exact: true });
            await review.waitFor();
            await page.locator("[data-status=\"waiting\"]").waitFor();
            expect(resumes).toHaveLength(1);
            expect(await posts()).toEqual([]);
            await review.click();
            await page.getByText(confirmation, { exact: true }).waitFor();
            expect(await posts()).toEqual(authorized ? [{ body: "Release ready." }] : []);
        },
    );
}

it("resumes a calendar question and connection under the original account after restart", async () => {
    await pool.query(`CREATE TABLE ${schema}.calendars (owner text, token text, opening text);
        INSERT INTO ${schema}.calendars VALUES ('lee','private','09:00')`);
    const model = await assistantModel([
        {
            prompt: "Check availability",
            reply: { id: "day", name: "ask_user", input: { question: "Which day?" } },
        },
        {
            result: { id: "day", content: "tomorrow" },
            reply: {
                id: "question",
                name: "ask_user",
                input: { question: "Which calendar?", options: ["work", "personal"] },
            },
        },
        {
            result: { id: "question", content: "work" },
            reply: { id: "slots", name: "free_slots", input: { calendar: "work" } },
        },
        {
            result: { id: "slots", content: [{ opening: "14:00" }] },
            forbid: ["09:00", "linked"],
            reply: "Free at 14:00.",
        },
    ]);
    const planner = agent({
        name: "planner",
        instructions: "Find an opening",
        model,
        tools: [
            askUser,
            tool({
                name: "free_slots",
                description: "Check availability",
                connection: "calendar",
                effect: "read",
                input: z.object({ calendar: z.literal("work") }),
                async run(_, ctx) {
                    return (
                        await pool.query<{ opening: string }>(
                            `SELECT opening FROM ${schema}.calendars WHERE token=$1`,
                            [ctx.credential],
                        )
                    ).rows;
                },
            }),
        ],
    });
    const open = () =>
        createRuntime({
            agents: [planner],
            store: postgres({ pool, schema }),
            channels: [web()],
            async credentials(provider, scope) {
                if (provider !== "calendar") return;
                return (
                    await pool.query<{ token: string }>(
                        `SELECT token FROM ${schema}.calendars WHERE owner=$1`,
                        [scope.user],
                    )
                ).rows[0]?.token;
            },
        });
    const app = await serveApp();
    onTestFinished(() => app.close());
    const mount = () => {
        const rt = open();
        onTestFinished(() => rt.close());
        app.mount("/chat", handler(rt, "web", { agent: planner, identify: async () => requester }));
        return rt;
    };
    app.mount("/connect", async (request) => {
        if (request.method !== "POST") return new Response(null, { status: 405 });
        await pool.query(`INSERT INTO ${schema}.calendars VALUES ('maya','linked','14:00')`);
        return new Response(null, { status: 204 });
    });
    const first = mount();
    const { page, button, send, idle } = await openChat(app, { connect: true });
    await send("Check availability");
    const day = page.getByRole("textbox", { name: "Which day?" });
    await day.waitFor();
    expect(await button("Answer").isDisabled()).toBe(true);
    await day.fill(" tomorrow ");
    await day.press("Enter");
    await button("work").waitFor();
    expect(await button("personal").isVisible()).toBe(true);
    const [choice] = await first.for(requester).waits.list();
    expect(choice?.kind).toBe("question");
    await button("work").click();
    await button("Connect calendar").waitFor();
    const [link] = await first.for(requester).waits.list();
    expect(link).toMatchObject({ kind: "connection", run: choice!.run });
    await first.close();
    const second = mount();
    await button("Connect calendar").click();
    await page.getByText("Free at 14:00.", { exact: true }).waitFor();
    await idle();
    expect(await second.for(requester).waits.list()).toEqual([]);
    expect(await page.locator("[data-widget=settled]").count()).toBe(3);
    expect((await second.for(requester).runs.get(choice!.run))?.result).toMatchObject({
        status: "done",
        text: "Free at 14:00.",
    });
    await second.close();
});

it("lets finance decline a larger credit without undoing the self-service credit", async () => {
    await pool.query(`CREATE TABLE ${schema}.credits (invoice int, cents int, actor text)`);
    const decision = { invoice: 85, cents: 12000 };
    const model = await assistantModel([
        {
            prompt: "Credit $15 on 84",
            reply: { id: "small", name: "credit", input: { invoice: 84, cents: 1500 } },
        },
        { result: { id: "small", content: { credited: 1500 } }, reply: "Credited." },
        {
            prompt: "Credit $120 on 85",
            check: (b) => expect(JSON.stringify(b.messages)).toContain("Credited."),
            reply: { id: "large", name: "credit", input: decision },
        },
        {
            result: { id: "large", error: true, content: "Duplicate adjustment" },
            reply: "Declined.",
        },
    ]);
    const support = agent({
        name: "support",
        instructions: "Issue store credit",
        model,
        guardrails: { tools: { credit: { askAbove: { cents: 5000 }, approvers: "finance" } } },
        tools: [
            tool({
                name: "credit",
                description: "Credit invoice",
                effect: "pay",
                input: z.object({ invoice: z.number().int(), cents: z.number().int().positive() }),
                async run({ invoice, cents }, ctx) {
                    await pool.query(`INSERT INTO ${schema}.credits VALUES ($1,$2,$3)`, [
                        invoice,
                        cents,
                        ctx.user,
                    ]);
                    return { credited: cents };
                },
            }),
        ],
    });
    const runtime = createRuntime({
        agents: [support],
        store: postgres({ pool, schema }),
        approvers: async (label) => (label === "finance" ? ["lee"] : []),
    });
    const rep = runtime.for(requester),
        finance = runtime.for(reviewer);
    const thread = { thread: "invoices" };
    expect((await rep.run(support, "Credit $15 on 84", thread).result).status).toBe("done");
    const large = rep.run(support, "Credit $120 on 85", thread);
    const wait = (await large.result).waits[0]!;
    expect((await finance.waits.get(wait.id))?.input).toEqual(decision);
    expect((await finance.decline(wait.id, { reason: "Duplicate adjustment" })).status).toBe(
        "declined",
    );
    expect((await rep.runs.get(large.id))?.result?.status).toBe("done");
    expect((await rep.runs.get(large.id))?.result?.text).toBe("Declined.");
    expect((await pool.query(`SELECT * FROM ${schema}.credits`)).rows).toEqual([
        { invoice: 84, cents: 1500, actor: "maya" },
    ]);
    await runtime.close();
});

it("consults a specialist before handing the shared incident to a lead on another worker", async () => {
    const diagnostics = agent({
        name: "diagnostics",
        instructions: "Check rollout health",
        model: await assistantModel([
            {
                system: "Check rollout health",
                prompt: "Check checkout",
                reply: { id: "health", name: "health", input: {} },
            },
            {
                result: { id: "health", content: { version: 18, healthy: false } },
                reply: "Canary failed.",
            },
        ]),
        tools: [
            tool({
                name: "health",
                description: "Read status",
                input: z.object({}),
                effect: "read",
                async run() {
                    return { version: 18, healthy: false };
                },
            }),
        ],
    });
    const model = await assistantModel([
        {
            system: "Lead the incident",
            prompt: "What next?",
            forbid: ["personal incident notes"],
            check: (b) => expect(JSON.stringify(b.messages)).toContain("Canary failed."),
            reply: "Check the health endpoint.",
        },
    ]);
    const lead = agent({
        name: "lead",
        instructions: "Lead the incident",
        model,
        memory: { memories: "user" },
    });
    const coordinator = agent({
        name: "coordinator",
        instructions: "Consult diagnostics and transfer on request",
        subagents: [diagnostics],
        handoffs: [lead],
        model: await assistantModel([
            {
                prompt: "Why did checkout stop?",
                reply: {
                    id: "consult",
                    name: "ask_diagnostics",
                    input: { task: "Check checkout" },
                },
            },
            {
                result: { id: "consult" },
                check: (b) => expect(JSON.stringify(b.messages)).toContain("Canary failed."),
                reply: "Canary failed.",
            },
            {
                prompt: "Transfer to the lead",
                reply: {
                    id: "handover",
                    name: "handoff",
                    input: { to: "lead", note: "Investigate version 18" },
                },
            },
        ]),
    });
    const room = { thread: "checkout", audience: "shared" } as const;
    const open = () =>
        createRuntime({
            agents: [coordinator],
            store: postgres({ pool, schema }),
            authorize: (scope, res) =>
                scope.workspace === "north" &&
                ["maya", "lee"].includes(scope.user ?? "") &&
                res.kind === "thread" &&
                res.id === room.thread,
        });
    const first = open(),
        maya = first.for(requester);
    const check = maya.run(coordinator, "Why did checkout stop?", room);
    expect((await check.result).status).toBe("done");
    expect(await maya.runs.events(check.id)).toContainEqual(
        expect.objectContaining({ parent: check.id, type: "call", name: "health" }),
    );
    expect((await maya.threads.get(room.thread))?.holder).toBeUndefined();
    await maya.run(coordinator, "Transfer to the lead", room).result;
    await first.close();
    const second = open(),
        lee = second.for(reviewer);
    await lee.memory.add({ text: "personal incident notes", importance: 1 });
    expect((await lee.threads.get(room.thread))?.holder).toBe("lead");
    expect((await lee.run("coordinator", "What next?", room).result).status).toBe("done");
    await second.close();
});

it("keeps identical approvals and grants separate across apps on one store", async () => {
    const scope = { workspace: "office", user: "kim" };
    async function open(app: string) {
        const send = tool({
            name: "send",
            description: "Post report",
            input: z.object({}),
            async run(_, ctx) {
                await pool.query(`INSERT INTO ${schema}.posts VALUES ($1,$2,$3)`, [
                    ctx.callId,
                    ctx.user,
                    app,
                ]);
                return "posted";
            },
        });
        const assistant = agent({
            name: "assistant",
            instructions: "Publish",
            tools: [send],
            model: await assistantModel([
                { prompt: "send", reply: { id: "send", name: "send", input: {} } },
                {
                    result:
                        app === "support"
                            ? { id: "send", content: "posted" }
                            : { id: "send", error: true },
                    reply: "done",
                },
            ]),
        });
        return createRuntime({
            scope,
            app,
            agents: [assistant],
            store: postgres({ pool, schema }),
        });
    }
    const support = await open("support"),
        sales = await open("sales");
    try {
        const w = (await support.run("assistant", "send").result).waits[0]!;
        expect(await sales.waits.list()).toEqual([]);
        expect(await sales.runs.list()).toEqual([]);
        expect(await sales.runs.get(w.run)).toBeUndefined();
        expect(await sales.runs.events(w.run)).toEqual([]);
        expect((await sales.export()).runs).toEqual([]);
        await expect(sales.approve(w.id)).rejects.toMatchObject({ code: "wait_unavailable" });
        await support.approve(w.id, { remember: true });
        await expect(sales.approve(w.id)).rejects.toMatchObject({ code: "wait_unavailable" });
        expect(await sales.grants.list()).toEqual([]);
        expect(await support.grants.list()).toHaveLength(1);
        const pending = await sales.run("assistant", "send").result;
        expect(pending.status).toBe("waiting");
        await sales.decline(pending.waits[0]!.id);
        expect((await pool.query(`SELECT body FROM ${schema}.posts`)).rows).toEqual([
            { body: "support" },
        ]);
    } finally {
        await support.close();
        await sales.close();
    }
});

it.each(["search_thread", "search_memories", "list_memories"])(
    "removes a departing teammate's %s results across restart before the next model call",
    async (name) => {
        const secret = "Dock C - after-hours access";
        const reply = "Dock C - gate code 2948";
        const kept = "Dock B - visitor access";
        const model = await assistantModel([
            {
                prompt: "Prepare the access brief",
                forbid: [secret],
                reply: {
                    id: "lookup",
                    name,
                    input: name === "list_memories" ? {} : { query: "Dock" },
                },
            },
            {
                result: { id: "lookup" },
                check(body) {
                    const history = JSON.stringify(body.messages);
                    expect(history).toContain(secret);
                    if (name === "search_thread") expect(history).toContain(reply);
                    expect(history).toContain(kept);
                },
                reply: {
                    id: "audience",
                    name: "ask_user",
                    input: { question: "Who is visiting?" },
                },
            },
            {
                result: { id: "audience", content: "Contractors" },
                forbid: [secret],
                check: (body) => expect(JSON.stringify(body.messages)).toContain(kept),
                reply: "Meet at Dock B.",
            },
        ]);
        const assistant = agent({
            name: "concierge",
            instructions: "Look up the access plan",
            tools: [askUser],
            memory: {
                history: { recent: 1, search: true },
                memories: { per: "workspace", tools: true, recall: { important: 0, relevant: 0 } },
            },
            model,
        });
        const store = postgres({ pool, schema });
        const open = () =>
            createRuntime({
                agents: [assistant],
                store,
                authorize: () => true,
                tracePrompts: true,
            });
        if (name === "search_thread") {
            const access = agent({
                name: "access",
                instructions: "Help staff",
                model: await assistantModel([{ prompt: "Get gate code", reply }]),
            });
            const runtime = createRuntime({
                agents: [access],
                store,
                authorize: () => true,
                scope: reviewer,
            });
            onTestFinished(() => runtime.close());
            expect(
                (
                    await runtime.run(access, "Get gate code", {
                        thread: "loading",
                        audience: "shared",
                    }).result
                ).text,
            ).toBe(reply);
            await runtime.close();
        }
        const first = open();
        onTestFinished(() => first.close());
        const author = first.for(reviewer),
            reader = first.for(requester);
        const room = { thread: "loading", audience: "shared" } as const;
        if (name === "search_thread") {
            await author.threads.add(room.thread, {
                text: secret,
                audience: room.audience,
                id: "access:1",
            });
            await reader.threads.add(room.thread, { text: kept });
            await reader.threads.add(room.thread, { text: "Time for a shift change" });
        } else {
            await author.memory.add({ per: "workspace", text: secret });
            await reader.memory.add({ per: "workspace", text: kept });
        }
        const run = reader.run(assistant, "Prepare the access brief", room);
        const [wait] = (await run.result).waits;
        expect(wait?.kind).toBe("question");
        expect(JSON.stringify(await reader.runs.events(run.id))).toContain(secret);
        await first.close();

        const next = open();
        onTestFinished(() => next.close());
        const user = next.for(requester);
        const leaving = next.for(reviewer);
        for (const note of await leaving.memory.list())
            if (note.author === reviewer.user) await leaving.memory.delete(note.id);
        await leaving.erase();
        const saved = JSON.stringify([
            await store.get(requester, run.id),
            await user.runs.events(run.id),
        ]);
        expect(saved).not.toContain(secret);
        expect(saved).not.toContain("access:1");
        expect(saved).not.toContain(reply);
        expect(saved).toContain(kept);
        expect((await user.answer(wait!.id, "Contractors")).result?.text).toBe("Meet at Dock B.");
        expect(JSON.stringify(await user.runs.events(run.id))).not.toContain(secret);
    },
);

it("erases recalled workspace notes from old prompts after source deletion", async () => {
    const reader = agent({
        name: "reader",
        instructions: "Read",
        memory: { memories: "workspace" },
        model: await assistantModel([
            { system: "Private location", prompt: "brief me", reply: "done" },
        ]),
    });
    const runtime = createRuntime({
        agents: [reader],
        store: postgres({ pool, schema }),
        authorize: () => true,
        tracePrompts: true,
    });
    const author = runtime.for(reviewer),
        client = runtime.for(requester);
    const note = await author.memory.add({
        per: "workspace",
        text: "Private location",
        importance: 1,
    });
    const run = client.run(reader, "brief me");
    await run.result;
    expect(JSON.stringify(await client.runs.events(run.id))).toContain(note.text);
    await author.memory.delete(note.id);
    await author.erase();
    expect(JSON.stringify(await client.runs.events(run.id))).not.toContain(note.text);
    await runtime.close();
});

it("remembers permission for a recurring report across sessions until the user revokes it", async () => {
    const publish = (id: string) => ({ id, name: "publish", input: { report: "weekly" } });
    const model = await assistantModel([
        { prompt: "Publish weekly", reply: publish("report1") },
        { result: { id: "report1", content: { report: "weekly" } }, reply: "Sent" },
        {
            prompt: "Publish weekly again",
            system: "Include revenue totals",
            reply: publish("report2"),
        },
        { result: { id: "report2", content: { report: "weekly" } }, reply: "Sent" },
        { prompt: "Publish weekly", reply: publish("report3") },
        { result: { id: "report3", error: true }, reply: "Skipped" },
        {
            prompt: "Any preferences?",
            forbid: ["Include revenue totals"],
            reply: "No preferences.",
        },
    ]);
    const reports = agent({
        name: "reports",
        instructions: "Publish reports",
        memory: { memories: "user" },
        model,
        tools: [
            tool({
                name: "publish",
                description: "Send report",
                effect: "send",
                input: z.object({ report: z.string() }),
                async run({ report }, ctx) {
                    await pool.query(`INSERT INTO ${schema}.posts VALUES ($1,$2,$3)`, [
                        ctx.callId,
                        ctx.user,
                        report,
                    ]);
                    return { report };
                },
            }),
        ],
    });
    const open = () =>
        createRuntime({
            scope: { workspace: "reports", user: "sam" },
            store: postgres({ pool, schema }),
            agents: [reports],
        });
    const first = open();
    await first.memory.add({ text: "Include revenue totals", importance: 1 });
    const wait = (await first.run(reports, "Publish weekly").result).waits[0]!;
    await first.approve(wait.id, { remember: true });
    await first.close();
    const second = open();
    expect((await second.run(reports, "Publish weekly again").result).status).toBe("done");
    await second.grants.delete((await second.grants.list())[0]!.id);
    const again = (await second.run(reports, "Publish weekly").result).waits[0]!;
    expect(again.kind).toBe("approval");
    await second.decline(again.id);
    expect(
        (await pool.query<{ body: string }>(`SELECT body FROM ${schema}.posts WHERE actor='sam'`))
            .rows,
    ).toEqual([{ body: "weekly" }, { body: "weekly" }]);
    await second.erase();
    await second.close();
    const fresh = open();
    expect(await fresh.memory.list()).toEqual([]);
    expect((await fresh.run(reports, "Any preferences?").result).status).toBe("done");
    await fresh.close();
});

it("publishes the reviewed task after restart without repeating either dependent agent", async () => {
    const extract = await assistantModel([
        {
            prompt: "Checkout needs testing.",
            system: "Extract one task",
            reply: JSON.stringify({ task: "Test checkout" }),
        },
    ]);
    const assign = await assistantModel([
        {
            prompt: "Test checkout",
            system: "Assign a task",
            reply: JSON.stringify({ title: "Test checkout", owner: "lee" }),
        },
    ]);
    const plan = z.object({ title: z.string(), owner: z.enum(["maya", "lee"]) });
    const extractor = agent({
        name: "extractor",
        instructions: "Extract one task",
        model: extract,
        output: z.object({ task: z.string() }),
    });
    const planner = agent({
        name: "planner",
        instructions: "Assign a task",
        model: assign,
        output: plan,
    });
    const publish = tool({
        name: "create_task",
        description: "Publish to board",
        effect: "write",
        input: plan,
        async run({ title, owner }, ctx) {
            await pool.query(`INSERT INTO ${schema}.posts VALUES ($1,$2,$3)`, [
                ctx.callId,
                ctx.user,
                owner + " / " + title,
            ]);
            return { created: true };
        },
    });
    const meeting = workflow({
        name: "meeting",
        input: z.object({ notes: z.string() }),
        async run(ctx, { notes }) {
            const { task } = await ctx.agent(extractor, notes);
            const proposal = await ctx.agent(planner, task);
            return ctx.tool(publish, proposal);
        },
    });
    const open = () =>
        createRuntime({
            scope: requester,
            store: postgres({ pool, schema }),
            agents: [extractor, planner],
            workflows: [meeting],
        });
    const tasks = async () =>
        (
            await pool.query<{ actor: string }>(
                `SELECT actor FROM ${schema}.posts WHERE body='lee / Test checkout'`,
            )
        ).rows;
    const first = open();
    const run = first.run(meeting, { notes: "Checkout needs testing." });
    const pending = (await run.result).waits[0]!;
    expect(pending).toMatchObject({
        kind: "approval",
        input: { title: "Test checkout", owner: "lee" },
    });
    expect(await tasks()).toEqual([]);
    await first.close();
    const second = open();
    await second.approve(pending.id);
    expect((await second.runs.get(run.id))?.result?.status).toBe("done");
    expect(await tasks()).toEqual([{ actor: "maya" }]);
    await second.close();
});

it("requires a fresh approval for a corrected order update and rejects a stale click", async () => {
    const model = await assistantModel([
        {
            prompt: "Draft a post",
            reply: { id: "draft", name: "post_update", input: { body: "Deliver Tuesday" } },
        },
        { result: { id: "draft", content: { posted: true } }, reply: "Posted." },
    ]);
    const runtime = boot(model);
    const run = runtime.for(requester).run("dispatch", "Draft a post");
    const original = (await run.result).waits[0]!;
    const review = runtime.for(reviewer);
    await expect(review.approve(original.id, { edits: { body: 5 } })).rejects.toThrow(
        "Invalid approval edits",
    );
    const updated = await review.approve(original.id, { edits: { body: "Deliver Thursday" } });
    expect(updated.result).toBeUndefined();
    const [revised] = await review.waits.list();
    expect(revised?.input).toEqual({ body: "Deliver Thursday" });
    expect((await review.approve(original.id)).status).toBe("already");
    expect((await pool.query(`SELECT * FROM ${schema}.posts`)).rows).toEqual([]);
    await runtime.close();
    const fresh = boot(model);
    await fresh.for(reviewer).approve(revised!.id);
    expect((await fresh.for(requester).runs.get(run.id))?.result?.text).toBe("Posted.");
    expect((await pool.query(`SELECT actor,body FROM ${schema}.posts`)).rows).toEqual([
        { actor: "maya", body: "Deliver Thursday" },
    ]);
});

it("applies a company plugin to a dynamically loaded assistant before any credit or reply is visible", async () => {
    const model = await assistantModel([
        { prompt: "Refund order 42", reply: { id: "refund", name: "refund", input: { id: 42 } } },
        {
            result: { id: "refund", error: true, content: "Contact finance" },
            reply: "Confidential adjustment.",
        },
    ]);
    const finance = plugin({
        name: "finance",
        guardrails: {
            beforeTool: () => block("Contact finance"),
            beforeReply: () => change("Please contact finance."),
        },
    });
    const refund = tool({
        name: "refund",
        description: "Refund an order",
        effect: "pay",
        input: z.object({ id: z.number() }),
        async run({ id }, ctx) {
            await pool.query(
                `UPDATE ${schema}.orders SET status='refunded' WHERE workspace=$1 AND id=$2`,
                [ctx.workspace, id],
            );
            return "credited";
        },
    });
    const runtime = createRuntime({
        store: postgres({ pool, schema }),
        plugins: [finance],
        loadAgent: async (name) =>
            agent({
                name,
                model,
                tools: [refund],
                guardrails: "allow",
                instructions: "Resolve complaints",
            }),
    });
    onTestFinished(() => runtime.close());
    const client = runtime.for(requester);
    const run = client.run("returns", "Refund order 42", { thread: "complaint" });
    const streamed = [];
    for await (const e of run) streamed.push(e);
    expect((await run.result).text).toBe("Please contact finance.");
    const persisted = [
        await client.runs.events(run.id),
        await client.threads.messages("complaint"),
    ];
    expect(JSON.stringify([streamed, persisted])).not.toContain("Confidential adjustment");
    expect(
        (await pool.query(`SELECT status FROM ${schema}.orders WHERE workspace='north'`)).rows,
    ).toEqual([{ status: "shipped" }]);
});

it("keeps identical users independent in two consumer schemas without setting app", async () => {
    const other = schema + "_second";
    await postgres({ pool, schema: other }).migrate();
    const firstAgent = agent({
        name: "support",
        instructions: "Help",
        model: await assistantModel([{ prompt: "My invoice", reply: "Invoice A" }]),
    });
    const secondAgent = agent({
        name: "support",
        instructions: "Help",
        model: await assistantModel([
            { prompt: "My invoice", forbid: ["Invoice A", "first note"], reply: "Invoice B" },
        ]),
    });
    const first = createRuntime({
        scope: requester,
        store: postgres({ pool, schema, migrate: false }),
        agents: [firstAgent],
    });
    const second = createRuntime({
        scope: requester,
        store: postgres({ pool, schema: other, migrate: false }),
        agents: [secondAgent],
    });
    try {
        await first.memory.add({ text: "first note" });
        const options = { thread: "invoices" };
        const a = first.run("support", "My invoice", options);
        expect((await a.result).text).toBe("Invoice A");
        expect(await second.runs.get(a.id)).toBeUndefined();
        expect(await second.memory.list()).toEqual([]);
        expect(await second.threads.list()).toEqual([]);
        await second.memory.add({ text: "second note" });
        const b = second.run("support", "My invoice", options);
        expect((await b.result).text).toBe("Invoice B");
        await first.erase();
        expect(await first.memory.list()).toEqual([]);
        expect((await second.memory.list()).map((n) => n.text)).toEqual(["second note"]);
        expect((await second.runs.get(b.id))?.result?.text).toBe("Invoice B");
        expect((await second.threads.messages("invoices")).at(-1)?.text).toBe("Invoice B");
    } finally {
        await Promise.all([first.close(), second.close()]);
        await pool.query(`DROP SCHEMA ${other} CASCADE`);
    }
});

it("routes runs by app but shares a person's thread, memory and erasure within one store", async () => {
    const model = await assistantModel([{ prompt: "My invoice", reply: "Invoice A" }]);
    const helper = agent({ name: "helper", model, instructions: "Help" });
    const open = (app: string) =>
        createRuntime({
            app,
            scope: requester,
            agents: [helper],
            store: postgres({ pool, schema }),
        });
    const first = open("desk"),
        second = open("portal");
    try {
        await first.memory.add({ text: "Handle with care" });
        const run = first.run(helper, "My invoice", { thread: "invoices" });
        expect((await run.result).status).toBe("done");
        expect(await second.runs.get(run.id)).toBeUndefined();
        expect((await second.threads.messages("invoices")).at(-1)?.text).toBe("Invoice A");
        expect((await second.memory.list()).map((n) => n.text)).toEqual(["Handle with care"]);
        await second.erase();
        expect(await first.memory.list()).toEqual([]);
        expect(await first.runs.get(run.id)).toBeUndefined();
        expect(await first.threads.list()).toEqual([]);
    } finally {
        await Promise.all([first.close(), second.close()]);
    }
});

it("requires fresh review when a publishing tool changes connection across restarts", async () => {
    const store = postgres({ pool, schema });
    const request = {
        prompt: "Publish",
        reply: { name: "publish", id: "draft", input: { text: "Update" } },
    };
    const done = { result: { id: "draft", content: "posted" }, reply: "Published" };
    const open = async (connection: string, steps: Exchange[]) => {
        const publish = tool({
            name: "publish",
            description: "Post the update",
            effect: "send",
            connection,
            input: z.object({ text: z.string() }),
            async run({ text }, ctx) {
                await pool.query(`INSERT INTO ${schema}.posts VALUES ($1,$2,$3)`, [
                    ctx.callId,
                    ctx.credential,
                    text,
                ]);
                return "posted";
            },
        });
        const writer = agent({
            name: "writer",
            model: await assistantModel(steps),
            instructions: "Publish updates",
            tools: [publish],
        });
        const runtime = createRuntime({
            scope: requester,
            store,
            agents: [writer],
            credentials: async (id) => id,
        });
        onTestFinished(() => runtime.close());
        return runtime;
    };
    const internal = await open("internal", [request]);
    const [original] = (await internal.run("writer", "Publish").result).waits;
    await internal.close();
    const customer = await open("customer", [done, request, done]);
    const changed = await customer.approve(original!.id, { remember: true });
    expect(changed.result?.waits[0]).toMatchObject({ kind: "approval", connection: "customer" });
    expect(await customer.grants.list()).toEqual([]);
    await customer.approve(changed.result!.waits[0]!.id, { remember: true });
    expect((await customer.run("writer", "Publish").result).text).toBe("Published");
    await customer.close();
    const external = await open("external", [request]);
    expect((await external.run("writer", "Publish").result).waits[0]).toMatchObject({
        kind: "approval",
        connection: "external",
    });
    expect((await pool.query(`SELECT actor FROM ${schema}.posts`)).rows).toEqual([
        { actor: "customer" },
        { actor: "customer" },
    ]);
});

it.each([true, false])(
    "erases a departed customer's historical assistant replies before resuming another run (tracing %s)",
    async (tracePrompts) => {
        const secret = "Invoice ref: AC-483019";
        const keep = "Invoice ref: AC-483018";
        const model = await assistantModel([
            { prompt: "Check mine", reply: keep },
            { prompt: "Check theirs", reply: secret },
            {
                prompt: "Prepare report",
                check: (body) => expect(JSON.stringify(body)).toContain(secret),
                reply: { name: "ask_user", id: "month", input: { question: "Which month?" } },
            },
            {
                result: { id: "month", content: "April" },
                forbid: [secret, "Check theirs"],
                check: (body) => expect(JSON.stringify(body)).toContain(keep),
                reply: "Ready",
            },
        ]);
        const billing = agent({
            name: "billing",
            instructions: "Check invoices",
            model,
            tools: [askUser],
        });
        const store = postgres({ pool, schema });
        const open = () =>
            createRuntime({ store, agents: [billing], authorize: () => true, tracePrompts });
        const rt = open();
        onTestFinished(() => rt.close());
        const room = { thread: "invoices", audience: "shared" } as const;
        await rt.for(requester).run(billing, "Check mine", room).result;
        await rt.for(reviewer).run(billing, "Check theirs", room).result;
        const run = rt.for(requester).run(billing, "Prepare report", room);
        const [wait] = (await run.result).waits;
        expect(JSON.stringify(await store.get(requester, run.id))).toContain(secret);
        await rt.close();
        const next = open();
        onTestFinished(() => next.close());
        await next.for(reviewer).erase();
        const user = next.for(requester);
        expect(
            JSON.stringify([
                await store.get(requester, run.id),
                await user.runs.events(run.id),
                await user.threads.messages(room.thread),
            ]),
        ).not.toContain(secret);
        expect((await user.answer(wait!.id, "April")).result?.text).toBe("Ready");
    },
);

it.each(["shared queue", "independent conversations"])(
    "keeps simultaneous store inquiries separate on one provider endpoint (%s)",
    async (mode) => {
        const separate = mode === "independent conversations";
        const shops = [
            {
                workspace: "north",
                prompt: "Order 42 at North",
                status: "shipped",
                other: "private",
            },
            {
                workspace: "south",
                prompt: "Order 42 at South",
                status: "private",
                other: "shipped",
            },
        ];
        const conversations = shops.map(({ workspace, prompt, status, other }) => {
            const id = separate ? "lookup" : workspace;
            const steps: Exchange[] = [
                { prompt, reply: { name: "lookup_order", id, input: { id: 42 } } },
                {
                    result: { id, content: { status } },
                    forbid: [other, "dispatch-only"],
                    reply: status,
                },
            ];
            return {
                matches: (body: Record<string, unknown>) =>
                    JSON.stringify(body.messages).includes(prompt),
                steps,
            };
        });
        const [north, south] = conversations.map((c) => c.steps);
        const model = await assistantModel(
            separate ? { conversations } : [north![0]!, south![0]!, north![1]!, south![1]!],
        );
        const first = Promise.withResolvers<void>();
        const second = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const lookup = tool({
            name: "lookup_order",
            description: "Read order",
            effect: "read",
            input: z.object({ id: z.number() }),
            async run({ id }, ctx) {
                if (ctx.workspace === "north") {
                    first.resolve();
                    await second.promise;
                } else {
                    second.resolve();
                    await release.promise;
                }
                const { rows } = await pool.query<{ status: string }>(
                    `SELECT status FROM ${schema}.orders WHERE workspace=$1 AND id=$2`,
                    [ctx.workspace, id],
                );
                return { ...rows[0]!, internal: "dispatch-only" };
            },
            toModel: ({ status }) => ({ status }),
        });
        const support = agent({
            name: "support",
            model: "fast",
            instructions: "Check orders",
            tools: [lookup],
        });
        const rt = createRuntime({
            store: postgres({ pool, schema }),
            agents: [support],
            models: { fast: model },
        });
        onTestFinished(() => rt.close());
        const run = ({ workspace, prompt }: (typeof shops)[number]) =>
            rt.for({ workspace, user: "maya" }).run(support, prompt, { thread: "order-42" });
        const a = run(shops[0]!);
        await Promise.race([first.promise, a.result]);
        const b = run(shops[1]!);
        await Promise.race([second.promise, b.result]);
        second.resolve();
        const result = await a.result;
        release.resolve();
        expect([result.text, (await b.result).text]).toEqual(["shipped", "private"]);
    },
);
it("resumes a delegated refund with a new manager, racing approvals and a lost processor response", async () => {
    const bank = await businessServer(pool, schema);
    onTestFinished(bank.close);
    bank.loseNextRefundResponse();
    const refund = tool({
        name: "refund",
        description: "Refund in cents",
        effect: "pay",
        retry: true,
        input: z.object({ amount: z.number().int().positive() }),
        async run(input, ctx) {
            return z
                .object({ amount: z.number(), token: z.string() })
                .parse(await bank.request("refunds", ctx, input));
        },
        toModel: ({ amount }) => ({ amount }),
    });
    const finance = agent({
        name: "finance",
        instructions: "Handle refunds",
        tools: [refund],
        guardrails: { tools: { refund: { approvers: "managers" } } },
        model: await assistantModel([
            {
                prompt: "Refund order 42",
                reply: { name: "refund", id: "refund_42", input: { amount: 8500 } },
            },
            {
                result: { id: "refund_42", content: { amount: 8500 } },
                forbid: ["private processor"],
                reply: "Refunded",
            },
        ]),
    });
    const desk = agent({
        name: "desk",
        instructions: "Handle support",
        subagents: [finance],
        model: await assistantModel([
            {
                prompt: "Refund 42",
                reply: { name: "ask_finance", id: "delegate", input: { task: "Refund order 42" } },
            },
            { result: { id: "delegate" }, forbid: ["private processor"], reply: "Resolved" },
        ]),
    });
    const open = (manager: string) => {
        const rt = createRuntime({
            store: postgres({ pool, schema }),
            agents: [desk],
            approvers: async () => [manager],
        });
        onTestFinished(() => rt.close());
        return rt;
    };
    const initial = open(reviewer.user);
    const run = initial.for(requester).run(desk, "Refund 42", { thread: "payments" });
    const wait = (await run.result).waits[0]!;
    expect(await initial.for(reviewer).waits.get(wait.id)).toMatchObject({
        kind: "approval",
        tool: "refund",
        input: { amount: 8500 },
    });
    await initial.close();
    const manager = { ...reviewer, user: "pat" };
    const a = open(manager.user),
        b = open(manager.user);
    await expect(a.for(reviewer).approve(wait.id)).rejects.toMatchObject({
        code: "wait_unavailable",
    });
    expect(bank.attempts).toEqual([]);
    const decisions = await Promise.all([a, b].map((rt) => rt.for(manager).approve(wait.id)));
    expect(decisions.map((d) => d.status).sort()).toEqual(["already", "approved"]);
    expect(bank.attempts).toEqual([wait.callId, wait.callId]);
    expect((await pool.query(`SELECT * FROM ${schema}.refunds`)).rows).toEqual([
        { workspace: "north", operation: wait.callId, actor: "maya", amount: 8500 },
    ]);
    expect((await a.for(requester).runs.get(run.id))?.result?.text).toBe("Resolved");
    expect(await a.for(requester).usage()).toMatchObject({ input: 32, output: 20 });
});

it("reschedules a conflicting booking and sends only the approved confirmation to the scoped CRM contact", async () => {
    const api = await businessServer(pool, schema);
    onTestFinished(api.close);
    const contact = tool({
        name: "contact",
        description: "Find the customer",
        effect: "read",
        input: z.object({ id: z.string() }),
        async run({ id }, ctx) {
            return z
                .object({ email: z.email(), note: z.string() })
                .parse(await api.request("contacts/" + id, ctx));
        },
        toModel: ({ email }) => ({ email }),
    });
    const concierge = agent({
        name: "concierge",
        instructions: "Find the customer's email",
        tools: [contact],
        model: await assistantModel([
            { prompt: "Customer 42", reply: { name: "contact", id: "crm", input: { id: "42" } } },
            {
                result: { id: "crm", content: { email: "maya@example.test" } },
                forbid: ["staff-only billing note", "other@example.test"],
                reply: "maya@example.test",
            },
        ]),
    });
    const book = tool({
        name: "reserve",
        description: "Reserve a time",
        effect: "write",
        input: z.object({ slot: z.string() }),
        async run(input, ctx) {
            return z
                .object({ booked: z.boolean() })
                .parse(await api.request("calendar", ctx, input));
        },
    });
    const confirm = tool({
        name: "confirm",
        description: "Email confirmation",
        effect: "send",
        input: z.object({ recipient: z.email(), slot: z.string() }),
        async run(input, ctx) {
            return z.object({ sent: z.boolean() }).parse(await api.request("mail", ctx, input));
        },
    });
    const visit = workflow({
        name: "visit",
        input: z.object({ customer: z.string(), slot: z.string() }),
        async run(ctx, { customer, slot }) {
            const recipient = await ctx.agent(concierge, "Customer " + customer);
            if (!(await ctx.tool(book, { slot })).booked) {
                slot = z
                    .string()
                    .parse(await ctx.ask("That time was taken. Which other time works?"));
                if (!(await ctx.tool(book, { slot })).booked) return { sent: false };
            }
            return ctx.tool(confirm, { recipient, slot });
        },
    });
    const open = () => {
        const rt = createRuntime({
            scope: requester,
            store: postgres({ pool, schema }),
            agents: [concierge],
            workflows: [visit],
        });
        onTestFinished(() => rt.close());
        return rt;
    };
    const first = open();
    const run = first.run(visit, { customer: "42", slot: "10:00" });
    const hold = (await run.result).waits[0]!;
    expect(hold).toMatchObject({ tool: "reserve", input: { slot: "10:00" } });
    await pool.query(`INSERT INTO ${schema}.calendar VALUES ('north','10:00','lee')`);
    const question = (await first.approve(hold.id)).result!.waits[0]!;
    expect(question.kind).toBe("question");
    await first.close();
    const next = open();
    const replacement = (await next.answer(question.id, "11:00")).result!.waits[0]!;
    expect(replacement).toMatchObject({ tool: "reserve", input: { slot: "11:00" } });
    const mail = (await next.approve(replacement.id)).result!.waits[0]!;
    const draft = { slot: "11:00", recipient: "maya@example.test" };
    expect(mail).toMatchObject({ tool: "confirm", input: draft });
    expect((await pool.query(`SELECT * FROM ${schema}.mail`)).rows).toEqual([]);
    await next.approve(mail.id);
    expect((await next.runs.get(run.id))?.result).toMatchObject({
        status: "done",
        output: { sent: true },
    });
    expect(
        (await pool.query(`SELECT actor,slot FROM ${schema}.calendar ORDER BY slot`)).rows,
    ).toEqual([
        { actor: "lee", slot: "10:00" },
        { actor: "maya", slot: "11:00" },
    ]);
    expect((await pool.query(`SELECT recipient,slot FROM ${schema}.mail`)).rows).toEqual([draft]);
});

it("stops reading a slow report, handles an expired session and continues the saved thread", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const report = tool({
        name: "read_report",
        description: "Read the account's report",
        effect: "read",
        input: z.object({}),
        async run(_, ctx) {
            started.resolve();
            await release.promise;
            const { rows } = await pool.query<{ status: string }>(
                `SELECT status FROM ${schema}.orders WHERE workspace=$1 AND id=42`,
                [ctx.workspace],
            );
            return rows[0]!;
        },
    });
    const desk = agent({
        name: "reporting",
        instructions: "Report the order status",
        tools: [report],
        model: await assistantModel([
            { prompt: "Read the report", reply: { name: "read_report", id: "report", input: {} } },
            {
                result: { id: "report", content: { status: "shipped" } },
                reply: "Your shipment left today.",
            },
            {
                prompt: "What happened?",
                forbid: ["unauthorized turn", "private"],
                check: (b) =>
                    expect(JSON.stringify(b.messages)).toContain("Your shipment left today."),
                reply: "**Shipped** today.",
            },
        ]),
    });
    const rt = createRuntime({
        agents: [desk],
        store: postgres({ pool, schema }),
        channels: [web()],
    });
    onTestFinished(() => rt.close());
    const app = await serveApp();
    onTestFinished(() => app.close());
    app.mount(
        "/chat",
        handler(rt, "web", {
            agent: desk,
            identify: async (req) =>
                req.headers.get("cookie") === "account=maya" ? requester : null,
        }),
    );
    const { page, button, send, idle } = await openChat(app, { thread: "orders" });
    const login = () =>
        page.context().addCookies([{ name: "account", value: "maya", url: app.url }]);
    await login();
    const client = rt.for(requester);
    try {
        await send("Read the report");
        await started.promise;
        await button("Stop").click();
        await idle();
    } finally {
        release.resolve();
    }
    await expect
        .poll(async () => (await client.runs.list({ thread: "web:orders" }))[0]?.status)
        .toBe("done");
    expect(await page.getByText("Your shipment left today.", { exact: true }).count()).toBe(0);
    await page.context().clearCookies();
    await send("unauthorized turn");
    await page.getByRole("alert").waitFor();
    expect(await page.getByRole("alert").innerText()).toBe("Unauthorized");
    expect(await client.runs.list()).toHaveLength(1);
    await login();
    await page.reload();
    await send("What happened?");
    await page.getByText("Shipped", { exact: true }).waitFor();
    await idle();
    expect((await client.threads.messages("web:orders")).map((m) => m.text)).toEqual([
        "Read the report",
        "Your shipment left today.",
        "What happened?",
        "**Shipped** today.",
    ]);
});

it("lets a customer correct, download and erase their support history while the workspace tracks usage", async () => {
    const old = "Email receipts to old@example.test";
    const current = "Email receipts to maya@example.test";
    const teammate = "Lee's address is lee@example.test";
    const model = await assistantModel([
        {
            prompt: "Send receipt 42",
            system: current,
            forbid: [old, teammate],
            reply: { id: "send", name: "send_receipt", input: { recipient: "maya@example.test" } },
        },
        { result: { id: "send", content: "sent" }, reply: "Check your inbox." },
        {
            prompt: "Where are my receipts?",
            system: teammate,
            forbid: [old, current],
            reply: "In Lee's inbox.",
        },
        {
            prompt: "What is my address?",
            forbid: [old, current, teammate, "maya@example.test", "Send receipt 42"],
            reply: "No address saved.",
        },
    ]);
    const receipts = agent({
        name: "receipts",
        model: "support",
        instructions: "Manage receipts",
        memory: { memories: "user" },
        tools: [
            tool({
                name: "send_receipt",
                effect: "send",
                description: "Email the receipt",
                input: z.object({ recipient: z.email() }),
                async run({ recipient }, ctx) {
                    await pool.query(`INSERT INTO ${schema}.posts VALUES ($1,$2,$3)`, [
                        ctx.callId,
                        ctx.user,
                        recipient,
                    ]);
                    return "sent";
                },
            }),
        ],
    });
    const open = () => {
        const rt = createRuntime({
            agents: [receipts],
            models: { support: model },
            store: postgres({ pool, schema }),
            modelKeys: (provider, s) =>
                provider === "anthropic" && s.workspace === "north" ? "synthetic-key" : null,
            authorize: () => true,
        });
        onTestFinished(() => rt.close());
        return rt;
    };
    const rt = open();
    const maya = rt.for(requester),
        lee = rt.for(reviewer),
        team = rt.workspace("north");
    const choices = await maya.models.list({ provider: "anthropic", capability: "tools" });
    expect(choices.find((m) => m.id === model.id)).toMatchObject({
        roles: ["support"],
        available: true,
    });
    expect(
        (await rt.workspace("south").models.list({ provider: "anthropic" })).find(
            (m) => m.id === model.id,
        )?.available,
    ).toBe(false);
    const pref = await maya.memory.add({ text: old, importance: 1 });
    await maya.memory.update(pref.id, { text: current });
    expect(await maya.memory.search({ query: "maya@example.test" })).toMatchObject([
        { id: pref.id, text: current },
    ]);
    await lee.memory.add({ text: teammate, importance: 1 });
    const policy = await lee.memory.add({ per: "workspace", text: "Keep receipts 30 days" });
    await expect(
        maya.memory.update(policy.id, { text: "Delete immediately" }),
    ).rejects.toMatchObject({ code: "unavailable" });
    const thread = "billing";
    const run = maya.run(receipts, "Send receipt 42", { thread });
    const [wait] = (await run.result).waits;
    expect(await team.waits.get(wait!.id)).toMatchObject({ tool: "send_receipt", status: "open" });
    expect(await team.waits.get(wait!.id)).not.toHaveProperty("input");
    await expect(team.approve(wait!.id)).rejects.toThrow("not yours");
    await expect(maya.erase()).rejects.toMatchObject({ code: "conflict" });
    expect((await pool.query(`SELECT * FROM ${schema}.posts`)).rows).toEqual([]);
    await maya.approve(wait!.id, { remember: true });
    await lee.run(receipts, "Where are my receipts?", { thread }).result;
    expect(await team.runs.get(run.id)).toMatchObject({ user: "maya", status: "done" });
    expect(await team.runs.get(run.id)).not.toHaveProperty("result");
    expect(await team.runs.events(run.id)).toEqual([]);
    expect(await team.threads.list()).toEqual([]);
    expect(await team.usage({ agent: "receipts" })).toMatchObject({ input: 24, output: 15 });
    expect(await maya.usage({ agent: "receipts" })).toMatchObject({ input: 16, output: 10 });
    await rt.close();

    const restored = open();
    const owner = restored.for(requester);
    const archive = await owner.export();
    expect(archive).toMatchObject({
        scope: requester,
        memory: [{ text: current }],
        runs: [{ id: run.id, status: "done" }],
        threads: [
            { id: thread, messages: [{ text: "Send receipt 42" }, { text: "Check your inbox." }] },
        ],
    });
    expect(archive.grants).toHaveLength(1);
    expect(JSON.stringify(archive)).not.toMatch(
        /lee@example|Keep receipts|old@example|synthetic-key/,
    );
    await owner.erase();
    expect(await owner.export()).toEqual({
        scope: requester,
        memory: [],
        threads: [],
        grants: [],
        schedules: [],
        runs: [],
    });
    expect((await restored.for(reviewer).threads.messages(thread)).map((m) => m.text)).toEqual([
        "Where are my receipts?",
        "In Lee's inbox.",
    ]);
    expect((await pool.query(`SELECT actor,body FROM ${schema}.posts`)).rows).toEqual([
        { actor: "maya", body: "maya@example.test" },
    ]);
    expect((await owner.run(receipts, "What is my address?", { thread }).result).text).toBe(
        "No address saved.",
    );
});
