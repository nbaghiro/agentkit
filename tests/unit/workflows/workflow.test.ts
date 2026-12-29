import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";
import {
    agent,
    ask,
    change,
    createRuntime,
    memoryStore,
    tool,
    workflow,
    ToolError,
    type BoundClient,
    type Durable,
    type Schedule,
    type Store,
} from "../../../sdk/src/runtime.ts";
import { postgres } from "../../../sdk/src/storage/postgres.ts";
import { newRunId, type RunId } from "../../../sdk/src/storage/store.ts";
import { scriptedModel, toolCall } from "../../../sdk/src/testing.ts";

const scope = { workspace: "w", user: "maya" };
const schema = "sdk_flow_" + randomUUID().replaceAll("-", "");
const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
const sql = postgres({ pool, schema });
beforeAll(() => sql.migrate());
afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
});
const stores: [string, () => Store][] = [
    ["memory", memoryStore],
    ["postgres", () => sql],
];
const text = z.string();

it("checks the stored size of a workflow input before starting a run", async () => {
    const report = workflow({
        name: "report",
        input: z.object({ title: z.string() }),
        async run(_, input) {
            return input.title;
        },
    });
    const maxInput = JSON.stringify({ title: "Daily" }).length;
    const sdk = createRuntime({ scope, workflows: [report], maxInput });
    try {
        expect(() => sdk.run(report, { title: "Weekly" })).toThrow(/maxInput/);
        expect(await sdk.runs.list()).toEqual([]);
        expect((await sdk.run(report, { title: "Daily" }).result).output).toBe("Daily");
    } finally {
        await sdk.close();
    }
});
type Dispatch = Parameters<Durable["bind"]>[1];
// Runs jobs in-process through the entry points a durable driver uses.
function fakeDurable(submit?: () => void) {
    const state: { dispatch?: Dispatch } = {};
    const dispatch = () => {
        if (!state.dispatch) throw new Error("Not bound");
        return state.dispatch;
    };
    const driver: Durable = {
        bind(_runtime, d) {
            state.dispatch = d;
        },
        async expire() {},
        async submit(job, signal) {
            submit?.();
            await dispatch().run(job, signal);
        },
        async resume(job) {
            await dispatch().run(job, new AbortController().signal);
        },
        async schedule(actor, s, operation) {
            if (operation === "runNow")
                await dispatch().fire(actor, s.id, newRunId(), new AbortController().signal);
        },
    };
    return { driver, dispatch };
}
// A store that can be made to fail every write, as a crashed worker stops writing.
function crashable(store: Store) {
    const state = { dead: false };
    const wrapped: Store = {
        ...store,
        async save(record) {
            if (state.dead) throw new Error("worker lost");
            return store.save(record);
        },
    };
    return { store: wrapped, state };
}

describe.each(stores)("workflow journal on the %s store", (_, makeStore) => {
    it("rejects an ID allocation inserted before a completed step on replay", async () => {
        const store = makeStore();
        function open(updated: boolean) {
            const flow = workflow({
                name: "order",
                input: text,
                async run(ctx) {
                    const before = updated ? ctx.id() : null;
                    await ctx.step("reserve", async () => "saved");
                    const after = ctx.id();
                    await ctx.approval("publish", { show: "ready" });
                    return [before, after];
                },
            });
            return createRuntime({ scope, workflows: [flow], store });
        }
        const first = open(false);
        const run = first.run("order", "prepare");
        const wait = (await run.result).waits[0]!;
        await first.close();
        const next = open(true);
        await next.approve(wait.id);
        expect((await next.runs.get(run.id))?.result?.code).toBe("replay_mismatch");
        await next.close();
    });
    it("refuses a deployment that replaces an interrupted step", async () => {
        const { store, state } = crashable(makeStore());
        const { driver, dispatch } = fakeDurable();
        const calls: string[] = [];
        function open(name: string) {
            const flow = workflow({
                name: "billing",
                input: text,
                async run(ctx) {
                    const key = ctx.id();
                    return ctx.step(name, async () => {
                        calls.push(name);
                        state.dead = name === "reserve";
                        return key;
                    });
                },
            });
            return createRuntime({ scope, workflows: [flow], store, durable: driver });
        }
        const first = open("reserve");
        const r = first.run("billing", "charge");
        await r.result;
        state.dead = false;
        await first.close();
        const saved = (await store.get(scope, r.id))!;
        expect(saved.workflow?.current?.name).toBe("step.reserve");
        const second = open("capture");
        await dispatch().run(
            { scope, id: r.id, version: saved.version },
            new AbortController().signal,
        );
        expect((await second.runs.get(r.id))?.result?.code).toBe("replay_mismatch");
        expect(calls).toEqual(["reserve"]);
        await second.close();
    });
    it.each(["project", "invalid", "review"])(
        "screens a reconciled payment receipt (%s) without repaying",
        async (mode) => {
            const { store, state } = crashable(makeStore());
            const { driver, dispatch } = fakeDurable();
            const model = scriptedModel([[toolCall("pay", {})], "done"]);
            const receipt = { id: "R1", internal: "PRIVATE_TEST_VALUE" };
            let writes = 0;
            const pay = tool({
                name: "pay",
                description: "Pay",
                input: z.object({}),
                output: z.object({ id: text, internal: text }),
                toModel: (value) => value.id,
                async run() {
                    writes++;
                    state.dead = true;
                    return receipt;
                },
            });
            const a = agent({
                name: "cashier",
                instructions: "Pay",
                model,
                tools: [pay],
                guardrails: {
                    tools: { pay: "allow" },
                    afterTool: () =>
                        mode === "review" ? ask() : change({ ...receipt, id: "reviewed" }),
                },
            });
            const c = createRuntime({ scope, agents: [a], store, durable: driver });
            const r = c.run(a, "pay now");
            await r.result;
            state.dead = false;
            const version = (await store.get(scope, r.id))!.version;
            await dispatch().run({ scope, id: r.id, version }, new AbortController().signal);
            const result = await c.runs.reconcile(r.id, {
                output: mode === "invalid" ? {} : receipt,
            });
            if (mode === "review") {
                expect(result.status).toBe("waiting");
                expect(model.requests).toHaveLength(1);
                await c.approve(result.waits[0]!.id);
            }
            expect(writes).toBe(1);
            expect(model.requests[1]?.messages.at(-1)?.content).toMatchObject([
                {
                    type: "tool_result",
                    content:
                        mode === "review"
                            ? "R1"
                            : mode === "invalid"
                              ? "Invalid tool output"
                              : "reviewed",
                    is_error: mode === "invalid",
                },
            ]);
            expect(JSON.stringify(model.requests)).not.toContain(receipt.internal);
            await c.close();
        },
    );
    it("validates a recovered workflow tool result before recording it in the journal", async () => {
        const { store, state } = crashable(makeStore());
        const { driver, dispatch } = fakeDurable();
        let writes = 0;
        const charge = tool({
            name: "charge",
            description: "Charge",
            input: z.object({}),
            output: z.object({ id: text }),
            async run() {
                writes++;
                state.dead = true;
                return { id: "123" };
            },
        });
        const flow = workflow({
            name: "invoice",
            input: text,
            async run(ctx) {
                return ctx.tool(charge, {});
            },
        });
        const c = createRuntime({ scope, workflows: [flow], store, durable: driver });
        const r = c.run(flow, "pay");
        const approval = (await r.result).waits[0]!;
        await expect(c.approve(approval.id)).rejects.toThrow();
        state.dead = false;
        const version = (await store.get(scope, r.id))!.version;
        await dispatch().run({ scope, id: r.id, version }, new AbortController().signal);
        expect((await c.runs.get(r.id))?.result?.code).toBe("unknown_outcome");
        const result = await c.runs.reconcile(r.id, { output: { id: "123", private: "discard" } });
        expect(result).toMatchObject({ status: "done", output: { id: "123" } });
        expect(result.output).toEqual({ id: "123" });
        expect(writes).toBe(1);
        await c.close();
    });
    it("repairs a lost schedule reference on replay and skips overlapping approvals", async () => {
        const backend = makeStore();
        const actor = { ...scope, workspace: randomUUID() };
        let fail = false;
        const store: Store = {
            ...backend,
            async update(owner, key, fn) {
                if (key === "schedules" && fail) {
                    fail = false;
                    throw Error("metadata unavailable");
                }
                return backend.update(owner, key, fn);
            },
        };
        const { driver, dispatch } = fakeDurable();
        const flow = workflow({
            name: "reports",
            input: text,
            async run(ctx) {
                return ctx.approval("post", { show: "daily report" });
            },
        });
        const c = createRuntime({ scope: actor, workflows: [flow], store, durable: driver });
        const schedule = await c.schedules.add(flow, {
            every: "1d",
            input: "send",
            overlap: "skip",
        });
        const id = newRunId();
        const fire = (run: RunId) =>
            dispatch().fire(actor, schedule.id, run, new AbortController().signal);
        fail = true;
        await expect(fire(id)).rejects.toThrow("metadata unavailable");
        expect(await c.runs.list()).toHaveLength(0);
        await fire(id);
        // An earlier worker could save the run before writing the schedule reference.
        await store.update<Schedule[]>(actor, "schedules", () => [schedule]);
        await fire(id);
        await fire(newRunId());
        expect(await c.waits.list()).toHaveLength(1);
        expect((await c.schedules.list())[0]?.last).toBe(id);
        await c.close();
    });
    it("preserves a nullable output through an agent call and journal replay", async () => {
        const model = scriptedModel(["null"]);
        const a = agent({
            name: "nullable",
            instructions: "x",
            model,
            output: z.string().nullable(),
        });
        const flow = workflow({
            name: "flow",
            input: text,
            async run(ctx, q) {
                const value = await ctx.agent(a, q);
                await ctx.approval("review", { show: { value } });
                return { value };
            },
        });
        const c = createRuntime({ agents: [a], workflows: [flow], scope, store: makeStore() });
        const [wait] = (await c.run(flow, "go").result).waits;
        expect(wait?.input).toEqual({ value: null });
        expect((await c.approve(wait!.id)).result?.output).toEqual({ value: null });
        expect(model.requests).toHaveLength(1);
        await c.close();
    });
    it("journals caught failures so the replay after a wait lines up", async () => {
        const store = makeStore();
        let fetches = 0;
        const flaky = tool({
            name: "flaky",
            description: "Fails",
            input: z.object({}),
            effect: "read",
            async run() {
                throw new ToolError("down");
            },
        });
        const seen: string[] = [];
        const flow = workflow({
            name: "retrying",
            input: text,
            async run(ctx) {
                let value = "";
                for (let i = 0; i < 2; i++) {
                    try {
                        value = await ctx.step("fetch", async () => {
                            fetches++;
                            if (fetches === 1) throw new TypeError("flaky");
                            return "ok";
                        });
                        break;
                    } catch (error) {
                        const e = error as Error & { code: string; cause: Error };
                        seen.push(`${e.code} ${e.message} ${e.cause.name}: ${e.cause.message}`);
                    }
                }
                try {
                    await ctx.tool(flaky, {});
                } catch (error) {
                    seen.push((error as Error).message);
                }
                const ok = await ctx.approval("send", { show: value });
                return ok.approved ? value : "no";
            },
        });
        const open = () => createRuntime({ workflows: [flow], store, scope });
        const wait = (await open().run(flow, "go").result).waits[0]!;
        const done = await open().approve(wait.id);
        expect(done.result).toMatchObject({ status: "done", output: "ok" });
        expect(fetches).toBe(2);
        // The replay rethrows each recorded failure exactly as the live run saw it.
        expect(seen.slice(2)).toEqual(seen.slice(0, 2));
        expect(seen[0]).toBe("step_failed Step \"fetch\" failed (TypeError) TypeError: flaky");
    });
    it("gives a step's output and a wait's input the same JSON value live and on replay", async () => {
        const store = makeStore();
        const shapes: string[] = [];
        const flow = workflow({
            name: "dates",
            input: text,
            async run(ctx) {
                const t = await ctx.step("load", async () => ({
                    at: new Date(0),
                    note: undefined,
                }));
                // Typed as JSON too: `at` is a string and `note` is gone.
                expectTypeOf(t).toEqualTypeOf<{ at: string }>();
                shapes.push(typeof t.at + ":" + Object.keys(t).join(","));
                const ok = await ctx.approval("send", { show: t });
                return ok.approved ? t.at : null;
            },
        });
        const open = () => createRuntime({ workflows: [flow], store, scope });
        const wait = (await open().run(flow, "go").result).waits[0]!;
        expect(wait.input).toEqual({ at: "1970-01-01T00:00:00.000Z" });
        const done = await open().approve(wait.id);
        expect(done.result).toMatchObject({ status: "done", output: "1970-01-01T00:00:00.000Z" });
        expect(shapes).toEqual(["string:at", "string:at"]);
    });
    it("rejects values JSON can't hold before any side effect", async () => {
        const store = makeStore();
        const sent: unknown[] = [];
        const send = tool({
            name: "send",
            description: "Send",
            input: z.object({ body: z.string() }),
            effect: "read",
            async run(input) {
                sent.push(input);
                return "sent";
            },
        });
        const bad = { big: { n: 1n }, nul: "a\u0000b" } as const;
        const flow = workflow({
            name: "bad",
            input: text,
            async run(ctx, kind) {
                if (kind === "show") return ctx.approval("x", { show: bad.big });
                if (kind === "tool") return ctx.tool(send, { body: bad.nul });
                return ctx.step("out", async () => bad.big);
            },
        });
        const c = createRuntime({ workflows: [flow], store, scope });
        const show = await c.run(flow, "show").result;
        expect(show).toMatchObject({ status: "failed", code: "invalid_input" });
        expect(show.error).toContain("a BigInt at .n");
        expect(await c.run(flow, "tool").result).toMatchObject({
            status: "failed",
            code: "invalid_input",
        });
        expect(sent).toEqual([]);
        expect(await c.run(flow, "out").result).toMatchObject({
            status: "failed",
            code: "invalid_output",
        });
        expect(() => c.run(flow, "x", { context: { n: 1n } })).toThrow("a BigInt");
    });
    it("records ctx.now() so replays see the same time, and it moves on after a sleep", async () => {
        const store = makeStore();
        const times: number[] = [];
        const flow = workflow({
            name: "clock",
            input: text,
            async run(ctx) {
                const start = ctx.now().getTime();
                await ctx.sleep("30ms");
                const woke = ctx.now().getTime();
                times.push(start, woke);
                await ctx.approval("check", { show: null });
                return woke - start;
            },
        });
        const open = () => createRuntime({ workflows: [flow], store, scope });
        const wait = (await open().run(flow, "go").result).waits[0]!;
        const done = await open().approve(wait.id);
        expect(done.result?.output).toBeGreaterThanOrEqual(29);
        expect(times.slice(2)).toEqual(times.slice(0, 2));
    });
    it("starts over with continueAsNew and keeps ids unique across generations", async () => {
        const store = makeStore();
        const ids: string[] = [];
        const flow = workflow({
            name: "loop",
            input: z.number(),
            async run(ctx, n) {
                ids.push(ctx.id());
                await ctx.step("tick", async () => n);
                if (n === 1) await ctx.approval("halfway", { show: n });
                if (n < 2) return ctx.continueAsNew(n + 1);
                return n;
            },
        });
        const open = () => createRuntime({ workflows: [flow], store, scope });
        const r = open().run(flow, 0);
        const wait = (await r.result).waits[0]!;
        expect(wait.callId).toBe(r.id + ":step-1-1");
        const done = await open().approve(wait.id);
        expect(done.result).toMatchObject({ status: "done", output: 2 });
        expect(new Set(ids)).toEqual(new Set([r.id + "-0", r.id + "-1-0", r.id + "-2-0"]));
        const stored = await store.get(scope, r.id);
        expect(stored?.workflow).toMatchObject({ input: 2, generation: 2 });
        expect(stored?.workflow?.entries).toHaveLength(1);
    });
});

describe("workflow rules", () => {
    it("rejects Promise.all over ctx calls and lets no stray call save afterwards", async () => {
        const store = memoryStore();
        let finished = false;
        const flow = workflow({
            name: "parallel",
            input: text,
            async run(ctx) {
                return Promise.all([
                    ctx.step("a", async () => {
                        await new Promise((resolve) => setTimeout(resolve, 30));
                        finished = true;
                        return 1;
                    }),
                    ctx.step("b", async () => 2),
                ]);
            },
        });
        const c = createRuntime({ workflows: [flow], store, scope });
        const r = c.run(flow, "go");
        const result = await r.result;
        expect(result).toMatchObject({ status: "failed", code: "invalid_config" });
        expect(result.error).toContain("Promise.all");
        expect(finished).toBe(true);
        const stored = await store.get(scope, r.id);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(await store.get(scope, r.id)).toEqual(stored);
        expect(stored?.workflow?.entries).toEqual([]);
    });
    it("lets a deploy add a patched step without breaking runs in flight", async () => {
        const store = memoryStore();
        let patched = false;
        const ran: string[] = [];
        const flow = workflow({
            name: "patch",
            input: text,
            async run(ctx) {
                await ctx.step("load", async () => ran.push("load"));
                if (patched && ctx.patched("audit"))
                    await ctx.step("audit", async () => ran.push("audit"));
                const ok = await ctx.approval("send", { show: null });
                return ok.approved;
            },
        });
        const open = () => createRuntime({ workflows: [flow], store, scope });
        const old = (await open().run(flow, "go").result).waits[0]!;
        patched = true;
        expect((await open().approve(old.id)).result?.status).toBe("done");
        expect(ran).toEqual(["load"]);
        const fresh = (await open().run(flow, "go").result).waits[0]!;
        expect((await open().approve(fresh.id)).result?.status).toBe("done");
        expect(ran).toEqual(["load", "load", "audit"]);
    });
    it("doesn't count in-process sleeps against the time limit, and has none by default", async () => {
        const flow = workflow({
            name: "nap",
            input: text,
            limits: { time: "40ms" },
            async run(ctx, how) {
                if (how === "work")
                    await ctx.step("slow", () => new Promise((r) => setTimeout(r, 80)));
                else await ctx.sleep("80ms");
                return how;
            },
        });
        const c = createRuntime({ workflows: [flow], scope });
        expect(await c.run(flow, "sleep").result).toMatchObject({ status: "done" });
        expect(await c.run(flow, "work").result).toMatchObject({
            status: "limit",
            code: "time_limit",
        });
        expect(() =>
            createRuntime({ workflows: [{ ...flow, limits: { steps: 3 } as never }] }),
        ).toThrow("limits take only time");
    });
    it("accepts sleeps and wait expiry longer than a Node timer can hold", async () => {
        const { driver } = fakeDurable();
        const flow = workflow({
            name: "month",
            input: text,
            async run(ctx) {
                await ctx.sleep("30d");
                return "woke";
            },
        });
        const store = memoryStore();
        const c = createRuntime({ workflows: [flow], store, scope, durable: driver });
        const r = c.run(flow, "go");
        // The fake driver returns once the job sleeps, where Temporal would wait for the timer.
        await r.result;
        const stored = await store.get(scope, r.id);
        expect(stored!.timer!.at - Date.now()).toBeGreaterThan(29 * 86400000);
        const ask = workflow({
            name: "ask",
            input: text,
            async run(ctx) {
                return ctx.approval("ok", { show: null });
            },
        });
        const long = createRuntime({
            workflows: [ask],
            scope,
            policy: () => ({ waitsExpire: "40d" }),
        });
        const wait = (await long.run(ask, "go").result).waits[0]!;
        expect(Date.parse(wait.expires) - Date.now()).toBeGreaterThan(39 * 86400000);
    });
});

describe("recovery", () => {
    const hang = workflow({
        name: "hang",
        input: text,
        async run(ctx, how) {
            if (how === "ask") return ctx.approval("ok", { show: null });
            return ctx.step("forever", () => new Promise<never>(() => {}));
        },
    });
    // Two runs the first runtime owns: one cut off mid-step and one waiting, already overdue.
    async function leftBehind(store: Store, first: BoundClient) {
        const hung = first.run(hang, "hang");
        const asked = (await first.run(hang, "ask").result).waits[0]!;
        await expect.poll(async () => (await store.get(scope, hung.id))?.owner).toBeTruthy();
        const record = (await store.get(scope, asked.run))!;
        record.waits[0]!.expires = new Date(Date.now() - 1).toISOString();
        expect(await store.save(record)).toBe(true);
        return { hung: hung.id, asked: asked.run };
    }
    async function recovered(store: Store, runs: { hung: string; asked: string }) {
        await expect
            .poll(async () => (await store.get(scope, runs.hung))?.result)
            .toMatchObject({ status: "failed", code: "interrupted" });
        await expect
            .poll(async () =>
                (await store.events(scope, runs.asked)).some(
                    (e) => e.type === "wait" && e.wait.status === "expired",
                ),
            )
            .toBe(true);
    }
    it("recovers at once what this process left before a quick restart", async () => {
        const store = memoryStore();
        const first = createRuntime({ workflows: [hang], store, scope, instance: "pod-1" });
        const runs = await leftBehind(store, first);
        // The earlier process's heartbeat is still fresh, but it had this instance name.
        createRuntime({ workflows: [hang], store, scope, instance: "pod-1" });
        await recovered(store, runs);
    });
    it("notices a peer that stops while it keeps running", async () => {
        vi.useFakeTimers({ toFake: ["setInterval", "Date"] });
        try {
            const base = memoryStore();
            let dead = false;
            const store: Store = {
                ...base,
                beat: (id, at) => (dead ? Promise.resolve() : base.beat(id, at)),
            };
            const first = createRuntime({ workflows: [hang], store, scope });
            createRuntime({ workflows: [hang], store, scope });
            const runs = await leftBehind(store, first);
            dead = true;
            await vi.advanceTimersByTimeAsync(30_000);
            expect((await store.get(scope, runs.hung))?.result).toBeUndefined();
            await vi.advanceTimersByTimeAsync(60_000);
            await recovered(store, runs);
        } finally {
            vi.useRealTimers();
        }
    });
    it("hands its runs over when it closes", async () => {
        const store = memoryStore();
        const first = createRuntime({ workflows: [hang], store, scope });
        const runs = await leftBehind(store, first);
        await first.close();
        expect(() => first.run(hang, "hang")).toThrow("closed");
        expect((await store.get(scope, runs.hung))?.result).toMatchObject({
            status: "failed",
            code: "interrupted",
        });
        createRuntime({ workflows: [hang], store, scope });
        await recovered(store, runs);
    });
    it("fails in-process runs cut off by a restart and re-arms open waits", async () => {
        const store = memoryStore();
        const flow = workflow({
            name: "hang",
            input: text,
            async run(ctx, how) {
                if (how === "ask") return ctx.approval("ok", { show: null });
                return ctx.step("forever", () => new Promise<never>(() => {}));
            },
        });
        const first = createRuntime({ workflows: [flow], store, scope });
        const hung = first.run(flow, "hang");
        const asked = (await first.run(flow, "ask").result).waits[0]!;
        await expect.poll(async () => (await store.get(scope, hung.id))?.owner).toBeTruthy();
        // The first runtime stops: its heartbeat is gone, and its wait is now overdue.
        const record = (await store.get(scope, asked.run))!;
        record.waits[0]!.expires = new Date(Date.now() - 1).toISOString();
        expect(await store.save(record)).toBe(true);
        createRuntime({ workflows: [flow], store: { ...store, alive: async () => [] }, scope });
        await expect
            .poll(async () => (await store.get(scope, hung.id))?.result)
            .toMatchObject({ status: "failed", code: "interrupted" });
        await expect
            .poll(async () =>
                (await store.events(scope, asked.run)).some(
                    (e) => e.type === "wait" && e.wait.status === "expired",
                ),
            )
            .toBe(true);
    });
    it("leaves runs alone while their runtime is alive", async () => {
        const store = memoryStore();
        const flow = workflow({
            name: "hang",
            input: text,
            async run(ctx) {
                return ctx.step("forever", () => new Promise<never>(() => {}));
            },
        });
        const r = createRuntime({ workflows: [flow], store, scope }).run(flow, "x");
        await expect.poll(async () => (await store.get(scope, r.id))?.owner).toBeTruthy();
        createRuntime({ workflows: [flow], store, scope });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect((await store.get(scope, r.id))?.result).toBeUndefined();
    });
    it("resubmits a durable job that was saved but never reached the driver", async () => {
        let down = true;
        const { driver, dispatch } = fakeDurable(() => {
            if (down) throw new Error("Temporal unreachable");
        });
        const store = memoryStore();
        const flow = workflow({
            name: "job",
            input: text,
            async run(ctx, q) {
                return ctx.step("work", async () => q.toUpperCase());
            },
        });
        const c = createRuntime({ workflows: [flow], store, scope, durable: driver });
        const r = c.run(flow, "go");
        expect((await r.result).status).toBe("failed");
        down = false;
        const resumed: string[] = [];
        await dispatch().recover(async (job) => {
            resumed.push(job.id);
        });
        expect(resumed).toEqual([]);
        const record = (await store.get(scope, r.id))!;
        record.queued = { version: record.version, at: new Date(0).toISOString() };
        expect(await store.save(record)).toBe(true);
        await dispatch().recover((job) => driver.resume(job));
        expect((await c.runs.get(r.id))?.result).toMatchObject({ status: "done", output: "GO" });
    });
    it("joins the job already running when a live durable run is recovered", async () => {
        const versions: number[] = [];
        let release = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const { driver } = fakeDurable();
        const submit = driver.submit;
        let first: Promise<void> | undefined;
        // Like Temporal with the same workflow id: a second submit waits on the running one.
        driver.submit = async (job, signal) => {
            versions.push(job.version);
            first ??= held.then(() => submit(job, signal));
            return first;
        };
        const store = memoryStore();
        const flow = workflow({
            name: "job",
            input: text,
            async run(ctx, q) {
                return ctx.step("work", async () => q.toUpperCase());
            },
        });
        const c = createRuntime({ workflows: [flow], store, scope, durable: driver });
        const r = c.run(flow, "go");
        await vi.waitFor(() => expect(versions).toHaveLength(1));
        // Saves since the submit move the record's version on; the job keeps its own.
        const record = (await store.get(scope, r.id))!;
        record.context = { touched: true };
        expect(await store.save(record)).toBe(true);
        const recovering = c.runs.recover(r.id);
        await vi.waitFor(() => expect(versions).toHaveLength(2));
        expect(versions[1]).toBe(versions[0]);
        release();
        expect(await r.result).toMatchObject({ status: "done", output: "GO" });
        expect(await recovering).toMatchObject({ status: "done" });
    });
    it("ends a durable run whose job kept failing", async () => {
        const { driver, dispatch } = fakeDurable(() => {
            throw new Error("down");
        });
        const store = memoryStore();
        const flow = workflow({
            name: "job",
            input: text,
            async run() {
                return "x";
            },
        });
        const c = createRuntime({ workflows: [flow], store, scope, durable: driver });
        const r = c.run(flow, "go");
        await r.result;
        const stored = (await store.get(scope, r.id))!;
        await dispatch().fail({ id: r.id, scope, version: stored.version }, "gave up");
        expect((await c.runs.get(r.id))?.result).toMatchObject({
            status: "failed",
            code: "internal",
            error: "gave up",
        });
    });
});

describe("reconcile", () => {
    it("stops an unsafe write after a lost worker, then finishes from the reconciled output", async () => {
        const { store, state } = crashable(memoryStore());
        const { driver, dispatch } = fakeDurable();
        const writes: string[] = [];
        const send = tool({
            name: "send",
            description: "Send",
            input: z.object({}),
            async run(_, ctx) {
                writes.push(ctx.callId);
                state.dead = true;
                return "sent";
            },
        });
        const model = scriptedModel([[toolCall("send", {})], "done"]);
        const a = agent({
            name: "mailer",
            instructions: "Send",
            guardrails: "allow",
            model,
            tools: [send],
        });
        const c = createRuntime({ agents: [a], store, scope, durable: driver });
        const r = c.run(a, "send it");
        expect((await r.result).status).toBe("failed");
        state.dead = false;
        const version = (await store.get(scope, r.id))!.version;
        await dispatch().run({ id: r.id, scope, version }, new AbortController().signal);
        expect((await c.runs.get(r.id))?.result).toMatchObject({ code: "unknown_outcome" });
        await expect(c.runs.reconcile(r.id, { retry: false } as never)).rejects.toThrow();
        const done = await c.runs.reconcile(r.id, { output: "sent at 9:00" });
        expect(done).toMatchObject({ status: "done", text: "done" });
        expect(writes).toHaveLength(1);
        expect(model.requests[1]?.messages.at(-1)?.content).toMatchObject([
            { type: "tool_result", content: "sent at 9:00", is_error: false },
        ]);
        await expect(c.runs.reconcile(r.id, { retry: true })).rejects.toThrow("no operation");
    });
    it("retries a lost step by default and reconciles a step marked retry: false", async () => {
        const { store, state } = crashable(memoryStore());
        const { driver, dispatch } = fakeDurable();
        const calls: string[] = [];
        const flow = workflow({
            name: "steps",
            input: text,
            async run(ctx, kind) {
                return ctx.step(
                    "charge",
                    async () => {
                        calls.push(kind);
                        if (calls.length === 1 || calls.length === 3) state.dead = true;
                        return kind + " charged";
                    },
                    { retry: kind === "safe" },
                );
            },
        });
        const c = createRuntime({ workflows: [flow], store, scope, durable: driver });
        const again = async (id: RunId) => {
            state.dead = false;
            const version = (await store.get(scope, id))!.version;
            await dispatch().run({ id, scope, version }, new AbortController().signal);
            return (await c.runs.get(id))?.result;
        };
        const safe = c.run(flow, "safe");
        expect((await safe.result).status).toBe("failed");
        expect(await again(safe.id)).toMatchObject({ status: "done", output: "safe charged" });
        const once = c.run(flow, "once");
        expect((await once.result).status).toBe("failed");
        expect(await again(once.id)).toMatchObject({ code: "unknown_outcome" });
        const done = await c.runs.reconcile(once.id, { output: "charged elsewhere" });
        expect(done).toMatchObject({ status: "done", output: "charged elsewhere" });
        expect(calls).toEqual(["safe", "safe", "once"]);
    });
});

describe("schedules", () => {
    it("checks time zones, refuses runNow while paused, skips while waiting and cleans up at", async () => {
        const { driver, dispatch } = fakeDurable();
        const store = memoryStore();
        const flow = workflow({
            name: "digest",
            input: text,
            async run(ctx, q) {
                if (q === "ask") await ctx.approval("send", { show: null });
                return q;
            },
        });
        const c = createRuntime({ workflows: [flow], store, scope, durable: driver });
        await expect(
            c.schedules.add(flow, { cron: "0 9 * * *", timezone: "Mars/Olympus", input: "x" }),
        ).rejects.toThrow("Invalid timezone");
        await expect(
            c.schedules.add(flow, { every: "1h", timezone: "UTC", input: "x" }),
        ).rejects.toThrow("Invalid timezone");
        const daily = await c.schedules.add(flow, {
            cron: "0 9 * * 1-5",
            timezone: "America/Vancouver",
            input: "ask",
        });
        expect(daily).toMatchObject({ timezone: "America/Vancouver", overlap: "skip" });
        await c.schedules.pause(daily.id);
        await expect(c.schedules.runNow(daily.id)).rejects.toThrow("paused");
        await c.schedules.resume(daily.id);
        const fire = () =>
            dispatch().fire(scope, daily.id, newRunId(), new AbortController().signal);
        await fire();
        await fire();
        expect((await c.runs.list()).map((r) => r.status)).toEqual(["waiting"]);
        const once = await c.schedules.add(flow, {
            at: new Date(Date.now() + 60000),
            input: "now",
        });
        await dispatch().fire(scope, once.id, newRunId(), new AbortController().signal);
        expect((await c.schedules.list()).map((s) => s.id)).toEqual([daily.id]);
        expect((await c.runs.list({ status: "done" }))[0]?.result?.output).toBe("now");
    });
});
