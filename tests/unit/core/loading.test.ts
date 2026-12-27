import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
    agent,
    askUser,
    createRuntime,
    memoryStore,
    tool,
    workflow,
    type Agent,
    type Delivery,
    type Durable,
    type ModelProvider,
    type Scope,
} from "../../../sdk/src/runtime.ts";
import { guard } from "../../../sdk/src/storage/records.ts";
import { newRunId } from "../../../sdk/src/storage/store.ts";
import { scriptedModel, toolCall } from "../../../sdk/src/testing.ts";

const maya = { workspace: "work", user: "maya" };
const lee = { workspace: "work", user: "lee" };
const send = () =>
    tool({
        name: "send",
        description: "Send",
        input: z.object({ to: z.string() }),
        effect: "send",
        async run({ to }) {
            return "sent to " + to;
        },
    });
// Sends once, then answers "done" after the tool result, however many runs share it.
const sender: ModelProvider = {
    id: "sender",
    async *stream({ messages }) {
        const replied = messages.at(-1)?.content.some((b) => b.type === "tool_result");
        yield {
            type: "done",
            cost: 0,
            stop: replied ? "end_turn" : "tool_use",
            content: replied
                ? [{ type: "text", text: "done" }]
                : [toolCall("send", { to: "a" }, "s")],
            usage: { input: 1, output: 1 },
        };
    },
};
// Agents as rows people edit: the instructions differ per user and change between calls.
function rows() {
    const table = new Map<string, string>([
        ["maya", "Be brief."],
        ["lee", "Be thorough."],
    ]);
    const calls: string[] = [];
    const loadAgent = vi.fn(async (name: string, scope: Scope): Promise<Agent | undefined> => {
        calls.push(name + ":" + (scope.user ?? ""));
        if (name !== "helper") return undefined;
        return agent({
            name,
            instructions: table.get(scope.user ?? "") ?? "Workspace.",
            model: sender,
            tools: [send()],
        });
    });
    return { table, calls, loadAgent };
}

describe("loadAgent", () => {
    it("resolves agents per scope at run time, checks them and caches each briefly", async () => {
        const { calls, loadAgent } = rows();
        const runtime = createRuntime({ loadAgent, store: memoryStore() });
        const first = runtime.for(maya).run("helper", "hi");
        const waiting = await first.result;
        expect(waiting.status).toBe("waiting");
        await runtime.for(lee).run("helper", "hi").result;
        await runtime.for(maya).run("helper", "again").result;
        // Cached per workspace, user and name.
        expect(calls).toEqual(["helper:maya", "helper:lee"]);
        const [wait] = waiting.waits;
        const answer = await runtime.for(maya).approve(wait!.id);
        expect(answer.status === "approved" && answer.result?.status).toBe("done");
        const unknown = await runtime.for(maya).run("nobody", "hi").result;
        expect(unknown).toMatchObject({ status: "failed", code: "unknown_target" });
    });
    it("fails a run whose loaded agent breaks the startup checks or has another name", async () => {
        const model = scriptedModel(["never"]);
        const runtime = createRuntime({
            async loadAgent(name) {
                if (name === "renamed") return agent({ name: "other", instructions: "x", model });
                return agent({
                    name,
                    instructions: "x",
                    model,
                    tools: [send(), send()],
                });
            },
        });
        const client = runtime.for(maya);
        expect(await client.run("renamed", "hi").result).toMatchObject({
            status: "failed",
            code: "invalid_config",
        });
        const broken = await client.run("broken", "hi").result;
        expect(broken).toMatchObject({ status: "failed", code: "invalid_config" });
        expect(broken.status === "failed" && broken.error).toContain("Duplicate tool name");
        expect(model.requests).toHaveLength(0);
    });
    it("resumes a loaded agent's run in a runtime that never saw the object", async () => {
        const store = memoryStore();
        const first = rows();
        const before = createRuntime({ loadAgent: first.loadAgent, store });
        const result = await before.for(maya).run("helper", "hi").result;
        const second = rows();
        second.table.set("maya", "Edited.");
        const after = createRuntime({ loadAgent: second.loadAgent, store });
        const answer = await after.for(maya).approve(result.waits[0]!.id);
        expect(answer.status === "approved" && answer.result?.status).toBe("done");
        expect(second.calls).toContain("helper:maya");
    });
    it("lets workflows call a loaded agent by name", async () => {
        const model = scriptedModel(["drafted"]);
        const flow = workflow({
            name: "flow",
            input: z.string(),
            async run(ctx, topic) {
                return ctx.agent("writer", topic);
            },
        });
        const runtime = createRuntime({
            workflows: [flow],
            async loadAgent(name) {
                return name === "writer"
                    ? agent({ name, instructions: "write", model })
                    : undefined;
            },
        });
        const result = await runtime.for(maya).run(flow, "cats").result;
        expect(result).toMatchObject({ status: "done", output: "drafted" });
    });
    it("schedules a loaded agent by name and delivers the scheduled run's reply", async () => {
        const { loadAgent } = rows();
        const delivered: Delivery[] = [];
        const state: { dispatch?: Parameters<Durable["bind"]>[1] } = {};
        const durable: Durable = {
            bind(_runtime, d) {
                state.dispatch = d;
            },
            async expire() {},
            async submit(job, signal) {
                await state.dispatch?.run(job, signal);
            },
            async resume(job) {
                await state.dispatch?.run(job, new AbortController().signal);
            },
            async schedule(actor, s, operation) {
                if (operation === "runNow")
                    await state.dispatch?.fire(
                        actor,
                        s.id,
                        newRunId(),
                        new AbortController().signal,
                    );
            },
        };
        const runtime = createRuntime({
            loadAgent,
            store: memoryStore(),
            durable,
            async deliver(item) {
                delivered.push(item);
            },
        });
        const client = runtime.for(maya);
        const schedule = await client.schedules.add("helper", { every: "1d", input: "daily" });
        await client.schedules.runNow(schedule.id);
        expect(delivered).toMatchObject([{ type: "wait", scope: maya, agent: "helper" }]);
        const wait = delivered[0]?.type === "wait" ? delivered[0].wait : undefined;
        await client.approve(wait!.id);
        expect(delivered.map((d) => d.type)).toEqual(["wait", "settled", "reply"]);
        expect(new Set(delivered.map((d) => d.id)).size).toBe(3);
    });
});

describe("loadAgent failures", () => {
    it("asks again after a passing failure, and refuses an object it didn't register", async () => {
        const { loadAgent } = rows();
        let down = 2;
        const flaky = async (name: string, scope: Scope) => {
            if (down-- > 0) throw new Error("connection reset");
            return loadAgent(name, scope);
        };
        const runtime = createRuntime({ loadAgent: flaky, store: memoryStore() });
        const client = runtime.for(maya);
        expect((await client.run("helper", "hi").result).status).toBe("waiting");
        const loaded = await loadAgent("helper", maya);
        expect(() => client.run(loaded!, "hi")).toThrow(
            expect.objectContaining({ code: "unknown_target" }),
        );
        down = 5;
        const broken = createRuntime({ loadAgent: flaky, store: memoryStore() }).for(maya);
        expect(await broken.run("helper", "hi").result).toMatchObject({
            status: "failed",
            code: "internal",
        });
    });
});

describe("ownership", () => {
    it("leaves a live peer's wait alone when the peer starts during recovery", async () => {
        const store = memoryStore();
        const mail = agent({
            name: "mail",
            instructions: "Send mail",
            model: sender,
            tools: [send()],
        });
        const writer = createRuntime({ agents: [mail], scope: maya, store, instance: "writer" });
        const scanned = Promise.withResolvers<void>();
        const reader = createRuntime({
            agents: [mail],
            instance: "reader",
            async deliver() {},
            store: {
                ...store,
                async unfinished() {
                    await writer.run(mail, "Send a").result;
                    return store.unfinished();
                },
                async outbox(filter) {
                    scanned.resolve();
                    return store.outbox(filter);
                },
            },
        });
        try {
            await scanned.promise;
            expect(await store.unfinished()).toMatchObject([
                { status: "waiting", owner: expect.stringMatching(/^writer#/) },
            ]);
        } finally {
            await reader.close();
            await writer.close();
        }
    });

    it("holds concurrent runs until the first heartbeat commits", async () => {
        const store = memoryStore();
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const mail = agent({
            name: "mail",
            instructions: "Send mail",
            model: sender,
            tools: [send()],
        });
        const sdk = createRuntime({
            scope: maya,
            agents: [mail],
            store: {
                ...store,
                async beat(id, at) {
                    started.resolve();
                    await release.promise;
                    await store.beat(id, at);
                },
            },
        });
        try {
            const a = sdk.run(mail, "Send a");
            await started.promise;
            const b = sdk.run(mail, "Send b");
            await new Promise((resolve) => setImmediate(resolve));
            expect(await store.unfinished()).toEqual([]);
            release.resolve();
            expect((await Promise.all([a.result, b.result])).map((r) => r.status)).toEqual([
                "waiting",
                "waiting",
            ]);
        } finally {
            release.resolve();
            await sdk.close();
        }
    });

    it.each(["first lookup", "retry after adoption"])(
        "leaves an approval open when reviewer lookup outlives shutdown (%s)",
        async (phase) => {
            let adopt = phase === "retry after adoption";
            const store = memoryStore();
            const checking = Promise.withResolvers<void>();
            const members = Promise.withResolvers<string[]>();
            const mail = agent({
                name: "mail",
                instructions: "Send",
                model: sender,
                tools: [send()],
                guardrails: { tools: { send: { approvers: "editors" } } },
            });
            const rt = createRuntime({
                store,
                agents: [mail],
                async approvers() {
                    if (adopt) {
                        adopt = false;
                        const [open] = await store.waits(maya.workspace);
                        const record = await store.get(maya, open!.wait.run);
                        expect(await store.save({ ...record!, owner: "replacement" })).toBe(true);
                        return [lee.user];
                    }
                    checking.resolve();
                    return members.promise;
                },
            });
            const run = rt.for(maya).run(mail, "Send");
            const [wait] = (await run.result).waits;
            const approval = rt.for(lee).approve(wait!.id);
            await checking.promise;
            await rt.close();
            members.resolve([lee.user]);
            await expect(approval).rejects.toMatchObject({ code: "unavailable" });
            expect((await store.wait(maya.workspace, wait!.id))?.wait.status).toBe("open");
            expect(await store.alive(0)).toEqual([]);
        },
    );

    it("drains a claim that is already committing when shutdown begins", async () => {
        const store = memoryStore();
        const saving = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const sent: string[] = [];
        const mail = agent({
            name: "mail",
            instructions: "Send",
            model: sender,
            tools: [
                tool({
                    name: "send",
                    description: "Send",
                    effect: "send",
                    input: z.object({ to: z.string() }),
                    async run({ to }) {
                        sent.push(to);
                        return "sent";
                    },
                }),
            ],
        });
        const sdk = createRuntime({
            scope: maya,
            agents: [mail],
            store: {
                ...store,
                async save(r, events, deliver) {
                    if (r.resumed && !r.result) {
                        saving.resolve();
                        await release.promise;
                    }
                    return store.save(r, events, deliver);
                },
            },
        });
        const run = sdk.run(mail, "Send");
        const [wait] = (await run.result).waits;
        const decision = sdk.approve(wait!.id);
        await saving.promise;
        const closing = sdk.close();
        release.resolve();
        await closing;
        expect((await decision).result).toMatchObject({ status: "failed", code: "interrupted" });
        expect(sent).toEqual([]);
        expect(await store.alive(0)).toEqual([]);
    });

    it("cannot reclaim an approval after closing during agent loading", async () => {
        const store = memoryStore();
        const mail = agent({
            name: "mail",
            instructions: "Send mail",
            model: sender,
            tools: [send()],
        });
        const first = createRuntime({ store, agents: [mail], scope: maya });
        const run = first.run(mail, "Send a");
        const [review] = (await run.result).waits;
        await first.close();
        const owner = (await store.get(maya, run.id))?.owner;
        const loading = Promise.withResolvers<void>();
        const loaded = Promise.withResolvers<Agent>();
        const closing = createRuntime({
            store,
            async loadAgent() {
                loading.resolve();
                return loaded.promise;
            },
        });
        await loading.promise;
        await closing.close();
        loaded.resolve(mail);
        await new Promise((resolve) => setImmediate(resolve));
        expect(await store.alive(0)).toEqual([]);
        expect((await store.get(maya, run.id))?.owner).toBe(owner);

        const next = createRuntime({ store, agents: [mail], scope: maya, instance: "replacement" });
        try {
            await expect
                .poll(async () => (await store.get(maya, run.id))?.owner)
                .toMatch(/^replacement#/);
            expect((await next.approve(review!.id)).result?.status).toBe("done");
        } finally {
            await next.close();
        }
    });

    it("adopts waiting runs of a stopped runtime only when it can run their agent", async () => {
        const store = memoryStore();
        const model = scriptedModel([[toolCall("ask_user", { question: "Which?" }, "q")]]);
        const asker = agent({ name: "asker", instructions: "ask", model, tools: [askUser] });
        const first = createRuntime({ agents: [asker], store });
        const run = first.for(maya).run(asker, "go");
        expect((await run.result).status).toBe("waiting");
        // The first runtime stops: its record still names it, and it no longer beats.
        const record = (await store.get(maya, run.id))!;
        record.owner = "stopped-runtime";
        await store.save(record);
        const other = agent({ name: "other", instructions: "x", model });
        createRuntime({ agents: [other], store });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect((await store.get(maya, run.id))?.owner).toBe("stopped-runtime");
        // Another app with an agent of the same name leaves it alone, and so does its sweep.
        const sent: string[] = [];
        createRuntime({
            agents: [asker],
            store,
            app: "billing",
            async deliver(item) {
                sent.push(item.type);
            },
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect((await store.get(maya, run.id))?.owner).toBe("stopped-runtime");
        expect(sent).toEqual([]);
        createRuntime({ agents: [asker], store });
        await vi.waitFor(async () =>
            expect((await store.get(maya, run.id))?.owner).not.toBe("stopped-runtime"),
        );
    });
    it("keeps each app's runs and deliveries to that app", async () => {
        const store = memoryStore();
        const model = scriptedModel(["one", "two"]);
        const helper = agent({ name: "helper", instructions: "x", model });
        const seen: Record<string, string[]> = { support: [], sales: [] };
        const make = (app: string) =>
            createRuntime({
                agents: [helper],
                store,
                app,
                async deliver(item) {
                    seen[app]!.push(item.type);
                    if (app === "support") throw new Error("down");
                },
            });
        const support = make("support");
        make("sales");
        await support.for(maya).run(helper, "hi", { thread: "t" }).result;
        expect((await store.outbox({ app: "support" })).length).toBe(0);
        expect(await store.outbox({ app: "sales" })).toEqual([]);
        expect(seen.sales).toEqual([]);
        expect(seen.support).toEqual(["reply"]);
    });
});

describe("limits and records", () => {
    it("caps how many progress events a tool stores and how large each is", async () => {
        const chatty = tool({
            name: "chatty",
            description: "Reports often",
            input: z.object({}),
            effect: "read",
            async run(_input, ctx) {
                ctx.progress({ big: "x".repeat(5000) });
                for (let i = 0; i < 500; i++) {
                    ctx.progress({ i });
                    await new Promise((resolve) => setTimeout(resolve, 0));
                }
                return "ok";
            },
        });
        const model = scriptedModel([[toolCall("chatty", {}, "c")], "done"]);
        const runtime = createRuntime({
            agents: [agent({ name: "a", instructions: "x", model, tools: [chatty] })],
        });
        const client = runtime.for(maya);
        const run = client.run("a", "go");
        await run.result;
        const progress = (await client.runs.events(run.id, { limit: 500 })).filter(
            (e) => e.type === "progress",
        );
        expect(progress.length).toBeGreaterThan(0);
        expect(progress.length).toBeLessThanOrEqual(100);
        expect(progress.every((e) => JSON.stringify(e).length < 4500)).toBe(true);
    });
    it("checks what a store returns and refuses values JSON would change", async () => {
        const store = memoryStore();
        const model = scriptedModel(["hi"]);
        const runtime = createRuntime({
            agents: [agent({ name: "a", instructions: "x", model })],
            store,
        });
        const client = runtime.for(maya);
        const run = client.run("a", "go");
        await run.result;
        const get = store.get.bind(store);
        vi.spyOn(store, "get").mockImplementation(async (scope, id) => {
            const record = await get(scope, id);
            return record && { ...record, seq: "seven" as unknown as number };
        });
        await expect(client.runs.get(run.id)).rejects.toMatchObject({ code: "invalid_record" });
        // A block's origin is a provider id; a record from before origins were kept has none.
        const turns = (origin: unknown) =>
            vi.mocked(store.get).mockImplementation(async (scope, id) => {
                const record = await get(scope, id);
                if (!record) return record;
                const block = { type: "thinking", thinking: "t", signature: "s", origin };
                const messages = [{ role: "assistant", content: [block] }];
                return {
                    ...record,
                    state: { ...record.state, messages },
                } as unknown as typeof record;
            });
        turns(42);
        await expect(client.runs.get(run.id)).rejects.toMatchObject({
            code: "invalid_record",
            message: "Store returned a content block with origin that isn't a string",
        });
        turns(undefined);
        expect(await client.runs.get(run.id)).toBeDefined();
        vi.mocked(store.get).mockRestore();
        // Writes are checked as strict JSON: a Date would come back as a string.
        const record = (await store.get(maya, run.id))!;
        const checked = guard(store);
        const dated = { ...record, context: { when: new Date() } };
        await expect(checked.save(dated)).rejects.toMatchObject({ code: "invalid_record" });
        expect(await checked.save(record)).toBe(true);
    });
});

describe("answers", () => {
    it("tells the approver who loses a race that the wait was already answered", async () => {
        const store = memoryStore();
        const { loadAgent } = rows();
        const approvers = async () => ["lee", "sam"];
        const first = createRuntime({ loadAgent, store, approvers });
        const result = await first.for(maya).run("helper", "hi").result;
        const id = result.waits[0]!.id;
        const answers = await Promise.all([
            first.for(maya).approve(id),
            createRuntime({ loadAgent, store, approvers }).for(maya).approve(id),
        ]);
        expect(answers.map((a) => a.status).sort()).toEqual(["already", "approved"]);
        expect(answers.find((a) => a.status === "already")).toMatchObject({
            settled: "approved",
            by: "maya",
        });
    });
});
