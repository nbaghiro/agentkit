import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
    agent,
    askUser,
    createRuntime,
    memoryStore,
    tool,
    workflow,
    type Durable,
    type ModelProvider,
    type RunEvent,
    type Store,
} from "../../../sdk/src/runtime.ts";
import { handler } from "../../../sdk/src/channels/channels.ts";
import { postgres } from "../../../sdk/src/storage/postgres.ts";
import { scriptedModel, toolCall } from "../../../sdk/src/testing.ts";

const scope = { workspace: "w", user: "maya" };
const lee = { workspace: "w", user: "lee" };
const schema = "sdk_events_" + randomUUID().replaceAll("-", "");
const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
const sql = postgres({ pool, schema });
afterAll(async () => {
    await sql.close();
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
});
// Each test gets its own workspace, so tests on the shared Postgres schema don't meet.
const stores: [string, () => Store][] = [
    ["memory", memoryStore],
    ["postgres", () => sql],
];
const fresh = () => {
    const workspace = "w-" + randomUUID();
    return { maya: { workspace, user: "maya" }, lee: { workspace, user: "lee" } };
};
// Streams a reply in several deltas, as a real model does.
function chunky(words: string[][], gate?: Promise<void>): ModelProvider {
    let call = 0;
    return {
        id: "chunky",
        async *stream() {
            const reply = words[call++] ?? ["done"];
            for (const w of reply) yield { type: "text", delta: w };
            await gate;
            yield {
                type: "done",
                cost: 0,
                stop: "end_turn",
                content: [{ type: "text", text: reply.join("") }],
                usage: { input: 1, output: 1 },
            };
        },
    };
}
// Counts what the runtime asks of a store.
function counted(store: Store) {
    const calls = { get: 0, events: 0, saved: [] as RunEvent[][] };
    const wrapped: Store = {
        ...store,
        get: (scope, id) => {
            calls.get++;
            return store.get(scope, id);
        },
        events: (scope, run, options) => {
            calls.events++;
            return store.events(scope, run, options);
        },
        save: (record, events = []) => {
            calls.saved.push(events);
            return store.save(record, events);
        },
    };
    return { store: wrapped, calls };
}
type Dispatch = Parameters<Durable["bind"]>[1];
function fakeDurable(slow = 0) {
    const state: { dispatch?: Dispatch } = {};
    const driver: Durable = {
        bind(_runtime, d) {
            state.dispatch = d;
        },
        async expire() {},
        async submit(job, signal) {
            await new Promise((resolve) => setTimeout(resolve, slow));
            await state.dispatch?.run(job, signal);
        },
        async resume() {},
        async schedule() {},
    };
    return driver;
}

describe.each(stores)("events on the %s store", (_, make) => {
    it("stores each model call's text as one event and writes every event once", async () => {
        const { store, calls } = counted(make());
        const { maya } = fresh();
        const lookup = tool({
            name: "lookup",
            description: "Look up",
            input: z.object({}),
            effect: "read",
            async run() {
                return { ok: true };
            },
        });
        let call = 0;
        const model: ModelProvider = {
            id: "m",
            async *stream() {
                const first = call++ === 0;
                for (const w of first ? ["Let ", "me ", "check"] : ["All ", "good"])
                    yield { type: "text", delta: w };
                yield {
                    type: "done",
                    cost: 0,
                    stop: first ? "tool_use" : "end_turn",
                    content: first
                        ? [{ type: "text", text: "Let me check" }, toolCall("lookup", {})]
                        : [{ type: "text", text: "All good" }],
                    usage: { input: 1, output: 1 },
                };
            },
        };
        const a = agent({ name: "a", instructions: "x", model, tools: [lookup] });
        const client = createRuntime({ agents: [a], store, scope: maya });
        const run = client.run(a, "hi");
        const live: RunEvent[] = [];
        for await (const e of run) live.push(e);
        const stored = await client.runs.events(run.id);
        const texts = stored.filter((e) => e.type === "text");
        expect(texts.map((e) => e.type === "text" && e.delta)).toEqual([
            "Let me check",
            "All good",
        ]);
        // Live deltas carry the seq of the stored event they merge into.
        const liveTexts = live.filter((e) => e.type === "text");
        expect(liveTexts).toHaveLength(5);
        expect(new Set(liveTexts.map((e) => e.seq))).toEqual(new Set(texts.map((e) => e.seq)));
        expect(stored.map((e) => e.seq)).toEqual(stored.map((_, i) => i + 1));
        // Each event is written by exactly one save: checkpoints add, never rewrite.
        const written = calls.saved.flat().map((e) => e.seq);
        expect(written).toEqual(stored.map((e) => e.seq));
        expect(await store.get(maya, run.id)).not.toHaveProperty("events");
    });
    it("cancels a turn still queued behind another on the same thread", async () => {
        const gate = Promise.withResolvers<void>();
        const model = chunky([["first"], ["third"]], gate.promise);
        const a = agent({ name: "a", instructions: "x", model });
        const { maya } = fresh();
        const client = createRuntime({ agents: [a], store: make(), scope: maya });
        const first = client.run(a, "one", { thread: "t" });
        await expect.poll(async () => (await client.runs.list()).length).toBe(1);
        const queued = client.run(a, "two", { thread: "t" });
        await new Promise((resolve) => setTimeout(resolve, 50));
        await queued.stop();
        expect(await queued.result).toMatchObject({ status: "stopped" });
        gate.resolve();
        expect(await first.result).toMatchObject({ status: "done", text: "first" });
        expect(await client.run(a, "three", { thread: "t" }).result).toMatchObject({
            text: "third",
        });
    });
    it("streams a durable run's stored events as they are saved, without polling", async () => {
        const { store, calls } = counted(make());
        const { maya } = fresh();
        const pause = tool({
            name: "pause",
            description: "Takes a while",
            input: z.object({}),
            effect: "read",
            async run() {
                await new Promise((resolve) => setTimeout(resolve, 600));
                return "ok";
            },
        });
        const a = agent({
            name: "a",
            instructions: "x",
            model: scriptedModel([[toolCall("pause", {})], "finished"]),
            tools: [pause],
        });
        const client = createRuntime({ agents: [a], store, scope: maya, durable: fakeDurable() });
        const run = client.run(a, "go");
        const seen: RunEvent[] = [];
        for await (const e of run) seen.push(e);
        expect((await run.result).text).toBe("finished");
        expect(seen.map((e) => e.seq)).toEqual(seen.map((_, i) => i + 1));
        expect(seen.at(-1)?.type).toBe("done");
        // The old loop re-read the whole record every 100 ms: at least six times here.
        expect(calls.get).toBeLessThan(5);
        expect(calls.events).toBeLessThan(12);
    });
    it("follows a stored run from a cursor until it finishes", async () => {
        const gate = Promise.withResolvers<void>();
        const a = agent({
            name: "a",
            instructions: "x",
            model: chunky([["hel", "lo"]], gate.promise),
        });
        const { maya } = fresh();
        const client = createRuntime({ agents: [a], store: make(), scope: maya });
        const run = client.run(a, "hi");
        await expect.poll(async () => (await client.runs.events(run.id)).length).toBe(1);
        const followed: RunEvent[] = [];
        const following = (async () => {
            for await (const e of client.runs.follow(run.id, { after: 1 })) followed.push(e);
        })();
        gate.resolve();
        await following;
        expect(followed[0]?.seq).toBe(2);
        expect(followed.map((e) => e.type)).toEqual(["text", "step", "done"]);
        expect(followed[0]).toMatchObject({ delta: "hello" });
        // A finished run with nothing after the cursor ends at once.
        const rest: RunEvent[] = [];
        for await (const e of client.runs.follow(run.id, { after: 4 })) rest.push(e);
        expect(rest).toEqual([]);
        await expect(async () => {
            for await (const e of client.runs.follow(run.id, { after: -1 })) rest.push(e);
        }).rejects.toMatchObject({ code: "invalid_input" });
    });
    it("follows past a wait that was answered, and stops at one still open", async () => {
        const { maya } = fresh();
        const post = tool({
            name: "post",
            description: "Post",
            input: z.object({}),
            effect: "send",
            async run() {
                return 1;
            },
        });
        const model = scriptedModel([[toolCall("post", {})], "posted"]);
        const a = agent({ name: "a", instructions: "x", model, tools: [post] });
        const client = createRuntime({ agents: [a], store: make(), scope: maya });
        const run = client.run(a, "go");
        const wait = (await run.result).waits[0]!;
        const open: RunEvent[] = [];
        for await (const e of client.runs.follow(run.id)) open.push(e);
        expect(open.at(-1)).toMatchObject({ type: "wait", wait: { status: "open" } });
        const stop = new AbortController();
        const replay = client.runs.follow(run.id, { signal: stop.signal });
        expect((await replay.next()).value).toEqual(open[0]);
        stop.abort();
        expect((await replay.next()).done).toBe(true);
        expect((await client.runs.follow(run.id, { signal: stop.signal }).next()).done).toBe(true);

        const cursor = open.at(-1)!.seq;
        const resume = client.runs.follow(run.id, { after: cursor });
        const next = resume.next();
        const future = client.runs.follow(run.id, { after: cursor + 100 }).next();
        await client.approve(wait.id);
        expect((await next).value).toMatchObject({ type: "wait", wait: { status: "approved" } });
        await resume.return(undefined);
        expect((await future).done).toBe(true);
        const all: RunEvent[] = [];
        for await (const e of client.runs.follow(run.id)) all.push(e);
        expect(all.at(-1)?.type).toBe("done");
        expect(all.length).toBeGreaterThan(open.length);
    });
    it("cleans a NUL or lone surrogate from tool output and model text instead of failing after the write", async () => {
        const { maya } = fresh();
        const sent: string[] = [];
        const send = tool({
            name: "send",
            description: "Send",
            input: z.object({}),
            effect: "send",
            async run() {
                sent.push("once");
                return { body: "a\u0000b\ud800", ["k\u0000"]: 1n };
            },
        });
        const a = agent({
            name: "a",
            instructions: "x",
            model: scriptedModel([[toolCall("send", {})], "done \u0000"]),
            tools: [send],
            guardrails: "allow",
        });
        const client = createRuntime({ agents: [a], store: make(), scope: maya });
        const run = client.run(a, "go");
        expect(await run.result).toMatchObject({ status: "done", text: "done �" });
        expect(sent).toEqual(["once"]);
        const result = (await client.runs.events(run.id)).find((e) => e.type === "result");
        expect(result).toMatchObject({ output: { body: "a�b�", "k�": "1" } });
    });
    it("hides expired waits from both clients' lists", async () => {
        const { maya } = fresh();
        const a = agent({
            name: "a",
            instructions: "x",
            model: scriptedModel([[toolCall("post", {})]]),
            tools: [
                tool({
                    name: "post",
                    description: "Post",
                    input: z.object({}),
                    effect: "send",
                    async run() {
                        return 1;
                    },
                }),
            ],
        });
        const store = make();
        const runtime = createRuntime({
            agents: [a],
            store,
            policy: () => ({ waitsExpire: "1s" }),
        });
        const client = runtime.for(maya);
        const run = client.run(a, "go");
        const wait = (await run.result).waits[0]!;
        expect(await client.waits.list()).toHaveLength(1);
        expect(await runtime.workspace(maya.workspace).waits.list()).toHaveLength(1);
        // Past its expiry, before any timer settles it.
        const r = (await store.get(maya, wait.run))!;
        r.waits[0]!.expires = new Date(Date.now() - 1).toISOString();
        expect(await store.save(r)).toBe(true);
        expect(await client.waits.list()).toEqual([]);
        expect(await client.waits.get(wait.id)).toBeUndefined();
        expect(await runtime.workspace(maya.workspace).waits.list()).toEqual([]);
        await run.stop();
    });
    it("preserves private invoice fields that resemble another user's identity or answer", async () => {
        const { maya, lee } = fresh();
        const invoice = {
            by: maya.user,
            at: "Warehouse C",
            value: 250,
            author: maya.user,
            from: maya.user,
            text: "Dispatch",
        };
        const flow = workflow({
            name: "invoice",
            input: z.string(),
            async run(ctx) {
                const amount = await ctx.step("fetch", async () => invoice);
                await ctx.approval("pay", { show: amount });
                return amount;
            },
        });
        const store = make();
        const runtime = createRuntime({ workflows: [flow], store });
        const client = runtime.for(lee);
        const r = client.run(flow, "A");
        const wait = (await r.result).waits[0]!;
        const before = await client.runs.events(r.id);
        await runtime.for(maya).erase();
        expect((await client.waits.get(wait.id))?.input).toEqual(invoice);
        expect(await client.runs.events(r.id)).toEqual(before);
        await client.approve(wait.id);
        expect((await client.runs.get(r.id))?.result?.output).toEqual(invoice);
        await runtime.close();
    });
    it("keeps private results intact while erasing an exact echo from shared history", async () => {
        const { maya, lee } = fresh();
        const a = agent({
            name: "echo",
            instructions: "Echo",
            model: scriptedModel(["OK", "a shared line"]),
        });
        const runtime = createRuntime({ store: make(), agents: [a], authorize: () => true });
        const m = runtime.for(maya),
            l = runtime.for(lee);
        const prior = l.run(a, "ready?", { thread: "mine" });
        await prior.result;
        await m.threads.add("room", { text: "OK", audience: "shared" });
        await m.threads.add("room", { text: "a shared line", audience: "shared" });
        const echo = l.run(a, "repeat", { thread: "room", audience: "shared" });
        await echo.result;
        await m.erase();
        for (const [run, id, text] of [
            [prior, "mine", "OK"],
            [echo, "room", "[erased]"],
        ] as const) {
            const result = { text, output: text };
            expect((await l.runs.get(run.id))?.result).toMatchObject(result);
            expect((await l.runs.events(run.id)).at(-1)).toMatchObject({ type: "done", result });
            expect((await l.threads.messages(id)).at(-1)?.text).toBe(text);
        }
        await runtime.close();
    });
    it("reports reasoning usage and returns the original backfill on duplicate delivery", async () => {
        const a = agent({
            name: "meter",
            instructions: "Reply",
            model: scriptedModel(["ok"], { input: 1, output: 9, reasoning: 7 }),
        });
        const c = createRuntime({ store: make(), agents: [a], scope: fresh().maya });
        const first = await c.threads.add("sales", { id: "1", text: "original" });
        expect(await c.threads.add("sales", { id: "1", text: "changed" })).toEqual(first);
        const result = await c.run(a, "go").result;
        expect(await c.usage()).toEqual({ ...result.usage, cost: result.cost });
        await c.close();
    });
    it("isolates pending deliveries by workspace and private owner", async () => {
        const { maya, lee } = fresh();
        const attempts: string[] = [];
        const a = agent({
            name: "delivery",
            instructions: "Reply",
            model: scriptedModel(["first", "second", "third", "fourth"]),
        });
        const runtime = createRuntime({
            agents: [a],
            store: make(),
            async deliver(item) {
                if (item.type !== "reply") return;
                attempts.push(item.result.text);
                if (item.result.text === "first") throw new Error("try later");
            },
        });
        for (const actor of [maya, lee, fresh().maya, maya]) {
            const r = runtime.for(actor).run(a, "go", { thread: "inbox" });
            expect((await r.result).status).toBe("done");
            await new Promise((resolve) => setTimeout(resolve, 3));
        }
        expect(attempts).toEqual(["first", "second", "third"]);
        await runtime.close();
    });
    it("joins the shared queue if another teammate creates the thread during authorization", async () => {
        const { maya, lee } = fresh();
        const checking = Promise.withResolvers<void>();
        const allowed = Promise.withResolvers<void>();
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const lookup = tool({
            name: "lookup",
            description: "Look up shipment",
            effect: "read",
            input: z.object({}),
            async run() {
                started.resolve();
                await release.promise;
                return "shipped";
            },
        });
        const fast = agent({
            name: "orders",
            instructions: "Check shipment",
            tools: [lookup],
            model: scriptedModel([[toolCall("lookup", {})], "Order shipped"]),
        });
        const follow = agent({
            name: "support",
            instructions: "Help",
            model: scriptedModel(["Noted"]),
        });
        const rt = createRuntime({
            agents: [fast, follow],
            store: make(),
            authorize: () => true,
            async canRun(scope) {
                if (scope.user === lee.user) {
                    checking.resolve();
                    await allowed.promise;
                }
                return true;
            },
        });
        const second = rt.for(lee).run(follow, "Record shipping date", { thread: "orders" });
        await checking.promise;
        const first = rt
            .for(maya)
            .run(fast, "Check shipment", { thread: "orders", audience: "shared" });
        try {
            await started.promise;
            allowed.resolve();
            const status = await Promise.race([
                second.result,
                new Promise((resolve) => setTimeout(() => resolve("queued"), 150)),
            ]);
            expect(status).toBe("queued");
            release.resolve();
            await Promise.all([first.result, second.result]);
            expect((await rt.for(maya).threads.messages("orders")).map((m) => m.text)).toEqual([
                "Check shipment",
                "Order shipped",
                "Record shipping date",
                "Noted",
            ]);
        } finally {
            allowed.resolve();
            release.resolve();
            await rt.close();
        }
    });
    it.each(["answer", "stop"])(
        "counts a waiting billing assistant exactly once on %s",
        async (action) => {
            const { maya } = fresh();
            const billing = agent({
                name: "billing",
                instructions: "Check invoice",
                tools: [askUser],
                model: scriptedModel(
                    [[toolCall("ask_user", { question: "Invoice number?" })], "Paid"],
                    { input: 70, output: 30 },
                    { price: () => 0.7 },
                ),
            });
            const desk = agent({
                name: "desk",
                instructions: "Delegate",
                subagents: [billing],
                model: scriptedModel(
                    [[toolCall("ask_billing", { task: "Check payment" })], "Sorted"],
                    { input: 10, output: 5 },
                    { price: () => 0.1 },
                ),
            });
            const rt = createRuntime({ scope: maya, agents: [desk], store: make() });
            try {
                const run = rt.run(desk, "Check billing");
                const waiting = await run.result;
                expect(waiting.usage).toMatchObject({ input: 80, output: 35 });
                expect((await rt.usage()).cost).toBeCloseTo(0.8);
                if (action === "stop") await run.stop();
                else await rt.answer(waiting.waits[0]!.id, "42");
                const result = (await rt.runs.get(run.id))?.result;
                const steps = (await rt.runs.events(run.id)).filter((e) => e.type === "step");
                const input = steps.reduce((n, e) => n + e.usage.input, 0);
                expect(input).toBe(action === "stop" ? 80 : 160);
                expect(result?.usage.input).toBe(input);
                expect((await rt.usage()).input).toBe(input);
                expect((await rt.usage()).cost).toBeCloseTo(action === "stop" ? 0.8 : 1.6);
            } finally {
                await rt.close();
            }
        },
    );
    it("keeps a private inbox usable when another person creates a shared inbox with the same ID", async () => {
        const { maya, lee } = fresh();
        const model = scriptedModel(["Private answer", "Team answer", "Private follow-up"]);
        const bot = agent({ name: "desk", instructions: "Help", model });
        const runtime = createRuntime({ agents: [bot], store: make(), authorize: () => true });
        const personal = runtime.for(maya),
            team = runtime.for(lee);
        const thread = "inbox";
        try {
            await personal.run(bot, "My invoice", { thread }).result;
            await team.run(bot, "Team order", { thread, audience: "shared" }).result;
            expect((await personal.run(bot, "Continue", { thread }).result).text).toBe(
                "Private follow-up",
            );
            expect(await personal.threads.list()).toEqual([{ id: thread }]);
            expect((await personal.threads.messages(thread)).map((m) => m.text)).toEqual([
                "My invoice",
                "Private answer",
                "Continue",
                "Private follow-up",
            ]);
            expect((await team.threads.messages(thread)).map((m) => m.text)).toEqual([
                "Team order",
                "Team answer",
            ]);
            expect(JSON.stringify(model.requests[2])).not.toContain("Team order");
        } finally {
            await runtime.close();
        }
    });
    it("allows independent private turns under the same thread name", async () => {
        const { maya, lee } = fresh();
        const block = Promise.withResolvers<void>(),
            entered = Promise.withResolvers<void>();
        const slow = agent({
            name: "slow",
            instructions: "Reply",
            model: {
                id: "pause",
                async *stream(request, signal) {
                    entered.resolve();
                    await block.promise;
                    yield* scriptedModel(["first"]).stream(request, signal);
                },
            },
        });
        const fast = agent({
            name: "fast",
            instructions: "Reply",
            model: scriptedModel(["second"]),
        });
        const runtime = createRuntime({ agents: [slow, fast], store: make() });
        const first = runtime.for(maya).run(slow, "go", { thread: "inbox" });
        await entered.promise;
        try {
            const second = runtime.for(lee).run(fast, "go", { thread: "inbox" });
            expect((await second.result).text).toBe("second");
        } finally {
            block.resolve();
            await first.result;
            await runtime.close();
        }
    });
    it("erases a person's words from copies in other people's runs", async () => {
        const { maya, lee } = fresh();
        const model = scriptedModel([
            "noted",
            [toolCall("post", { note: "Maya's private plan" })],
            "posted",
        ]);
        const post = tool({
            name: "post",
            description: "Post",
            input: z.object({ note: z.string() }),
            effect: "send",
            async run() {
                return 1;
            },
        });
        const a = agent({
            name: "a",
            instructions: "x",
            model,
            tools: [post],
            guardrails: { tools: { post: { approvers: "team" } } },
        });
        const runtime = createRuntime({
            agents: [a],
            store: make(),
            authorize: () => true,
            tracePrompts: true,
            approvers: async () => ["maya"],
        });
        const m = runtime.for(maya);
        const l = runtime.for(lee);
        await m.run(a, "Maya's private plan", { thread: "room", audience: "shared" }).result;
        const leeRun = l.run(a, "post it", { thread: "room", audience: "shared" });
        const leeResult = await leeRun.result;
        expect(leeResult).toMatchObject({ status: "waiting" });
        const wait = leeResult.waits[0]!;
        expect(JSON.stringify(await l.runs.events(leeRun.id))).toContain("Maya's private plan");
        expect((await m.approve(wait.id)).status).toBe("approved");
        expect(JSON.stringify(await l.runs.events(leeRun.id))).toContain("\"by\":\"maya\"");
        await m.erase();
        const answers = await l.waits.list({ status: "approved" });
        expect(answers.find((row) => row.id === wait.id)?.answer?.by).toBe("");
        const events = JSON.stringify(await l.runs.events(leeRun.id));
        const record = JSON.stringify(await l.runs.get(leeRun.id));
        for (const copy of [events, record]) {
            expect(copy).not.toContain("\\\"from\\\":\\\"maya\\\"");
            expect(copy).not.toContain("\"by\":\"maya\"");
        }
        // The prompt's copy of Maya's turn is gone, not the tool input the model wrote.
        expect(events).toContain("[erased]");
        expect((await l.threads.messages("room")).map((x) => x.author)).toEqual(["lee", "a"]);
        expect(await m.runs.list()).toEqual([]);
    });
    it("erases a person's words from JSON tool results, author names and recalled memories", async () => {
        const { maya, lee } = fresh();
        const history = tool({
            name: "history",
            description: "Read the thread",
            input: z.object({}),
            effect: "read",
            async run() {
                return [{ author: "maya", text: "Maya's private plan" }];
            },
        });
        const model = scriptedModel(["noted", [toolCall("history", {})], "read"]);
        const a = agent({
            name: "a",
            instructions: "x",
            model,
            tools: [history],
            memory: { memories: "workspace" },
        });
        const runtime = createRuntime({
            agents: [a],
            store: make(),
            authorize: () => true,
            tracePrompts: true,
        });
        const m = runtime.for(maya);
        const l = runtime.for(lee);
        await m.memory.add({ per: "workspace", text: "Maya's home address", importance: 1 });
        await m.run(a, "Maya's private plan", { thread: "room", audience: "shared" }).result;
        const leeRun = l.run(a, "what did she say?", { thread: "room", audience: "shared" });
        expect((await leeRun.result).status).toBe("done");
        const before = JSON.stringify(await l.runs.events(leeRun.id));
        expect(before).toContain("Maya's home address");
        expect(before).toContain("\\\"author\\\":\\\"maya\\\"");
        await m.erase();
        const events = JSON.stringify(await l.runs.events(leeRun.id));
        const record = JSON.stringify(await l.runs.get(leeRun.id));
        for (const copy of [events, record]) {
            expect(copy).not.toContain("Maya's private plan");
            expect(copy).not.toContain("Maya's home address");
            expect(copy).not.toContain("\\\"author\\\":\\\"maya\\\"");
        }
    });
});

describe("webchat events", () => {
    it("follows a run live and marks only whole events with an id", async () => {
        const gate = Promise.withResolvers<void>();
        const a = agent({
            name: "chat",
            instructions: "x",
            model: chunky([["hel", "lo"]], gate.promise),
        });
        const runtime = createRuntime({ agents: [a] });
        const handle = handler(runtime, "web", {
            agent: "chat",
            identify: async () => scope,
            trace: true,
        });
        const posted = await handle(
            new Request("http://chat/messages", {
                method: "POST",
                headers: { "content-type": "application/json", accept: "text/event-stream" },
                body: JSON.stringify({ text: "hi", thread: "t" }),
            }),
        );
        const reader: ReadableStreamDefaultReader<Uint8Array> = posted.body!.getReader();
        const first = new TextDecoder().decode((await reader.read()).value);
        expect(first).toMatch(/^id: 1\ndata: .*"start"/);
        const id = (JSON.parse(first.split("data: ")[1]!) as RunEvent).run;
        // Another request picks the run up from the cursor while it is still going.
        const followed = await handle(new Request("http://chat/events?run=" + id + "&after=1"));
        gate.resolve();
        const live = first + new TextDecoder().decode((await reader.read()).value);
        let rest = "";
        for (;;) {
            const next = await reader.read();
            if (next.done) break;
            rest += new TextDecoder().decode(next.value);
        }
        const all = live + rest;
        expect(all).toMatch(/\ndata: \{"type":"text","delta":"hel"/);
        expect(all).not.toMatch(/id: \d+\ndata: \{"type":"text"/);
        expect(all).toContain("\"type\":\"step\"");
        const stored = await followed.text();
        expect(stored).toMatch(/id: 2\ndata: \{"type":"text","delta":"hello"/);
        expect(stored).toContain("\"type\":\"done\"");
        // Not this person's run: an empty stream.
        const other = handler(runtime, "web", { agent: "chat", identify: async () => lee });
        expect(await (await other(new Request("http://chat/events?run=" + id))).text()).toBe("");
    });
});
