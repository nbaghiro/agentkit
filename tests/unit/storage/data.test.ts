import { expect, it } from "vitest";
import { z } from "zod";
import {
    agent,
    createRuntime,
    memoryStore,
    person,
    tool,
    workflow,
} from "../../../sdk/src/runtime.ts";
import { scriptedModel, toolCall } from "../../../sdk/src/testing.ts";

const scope = { workspace: "alpha", user: "maya" };
const other = { ...scope, user: "lee" };
const storeAgent = { name: "orders", instructions: "Help" };
const post = tool({
    name: "post",
    description: "Publish",
    effect: "send",
    input: z.object({ id: z.number() }),
    async run(input, ctx) {
        return { ...input, owner: ctx.user };
    },
});
it("shares attributed turns across runtimes, never personal recall, and pages backwards", async () => {
    const store = memoryStore();
    const model = scriptedModel(["one", "two", "three"]);
    const a = agent({ ...storeAgent, model, memory: { memories: "user" } });
    const build = () =>
        createRuntime({ agents: [a], store, authorize: (_, access) => access.id !== "hidden" });
    const maya = build().for(scope),
        lee = build().for(other);
    const secret = await maya.memory.add({ text: "private detail", importance: 1 });
    await maya.memory.update(secret.id, { text: "private address" });
    expect((await maya.memory.search({ query: "address" }))[0]?.id).toBe(secret.id);
    expect(await lee.memory.list()).toEqual([]);
    const workspace = await maya.memory.add({ per: "workspace", text: "spare parts" });
    expect(await lee.memory.list({ per: "workspace" })).toEqual([workspace]);
    await expect(lee.memory.delete(workspace.id)).rejects.toThrow();
    await expect(maya.memory.add({ per: "user", owner: "lee", text: "invalid" })).rejects.toThrow();
    await expect(maya.memory.add({ text: "invalid", importance: 2 })).rejects.toThrow();
    await maya.run(a, "hello", { thread: "dm" }).result;
    expect(model.requests[0]?.system).toContain("private address");
    expect(await lee.threads.messages("dm")).toEqual([]);
    await expect(maya.threads.add("hidden", { text: "hi", audience: "shared" })).rejects.toThrow();
    await maya.threads.add("group", { text: "hi", audience: "shared", id: "1" });
    await maya.threads.add("group", { text: "hi", id: "1" });
    await Promise.all([
        maya.run(a, "where?", { thread: "group" }).result,
        lee.run(a, "hello", { thread: "group" }).result,
    ]);
    expect(model.requests[1]?.system).not.toContain("private address");
    expect(model.requests[2]?.messages).toEqual([
        {
            role: "user",
            content: [
                { type: "text", text: JSON.stringify({ from: "maya", text: "hi" }) },
                { type: "text", text: JSON.stringify({ from: "maya", text: "where?" }) },
            ],
        },
        { role: "assistant", content: [{ type: "text", text: "two" }] },
        {
            role: "user",
            content: [{ type: "text", text: JSON.stringify({ from: "lee", text: "hello" }) }],
        },
    ]);
    expect((await lee.threads.get("group"))?.participants).toEqual(["maya", "lee"]);
    const last = await lee.threads.messages("group", { limit: 2 });
    expect(
        (await lee.threads.messages("group", { before: last[0]!.id })).map((x) => x.text),
    ).toEqual(["hi", "where?", "two"]);
    expect((await maya.run(a, "bad", { thread: "dm", audience: "shared" }).result).status).toBe(
        "failed",
    );
    const { threads } = await maya.export();
    expect(threads).toHaveLength(2);
    expect(threads.find((t) => t.id === "group")?.messages.map((m) => m.text)).toEqual([
        "hi",
        "where?",
        "two",
    ]);
    await maya.memory.delete(secret.id);
    await maya.erase();
    expect(await maya.runs.list()).toEqual([]);
    expect(await lee.memory.list()).toEqual([]);
    expect((await lee.threads.get("group"))?.participants).toEqual(["lee"]);
});
it.each(["same words", "clipped", "interrupted"])(
    "erases only the reviewer's decline from a shared run (%s)",
    async (mode) => {
        const backend = memoryStore();
        let disconnect = false;
        const store: typeof backend = {
            ...backend,
            async save(...args) {
                if (disconnect) {
                    disconnect = false;
                    throw new Error("Connection lost after event redaction");
                }
                return backend.save(...args);
            },
        };
        const a = agent({
            ...storeAgent,
            tools: [post],
            model: scriptedModel([[toolCall("post", { id: 42 })], "held"]),
            guardrails: { tools: { post: { approvers: "finance" } } },
        });
        const runtime = createRuntime({
            store,
            agents: [a],
            tracePrompts: true,
            approvers: async () => [other.user],
        });
        const author = runtime.for(scope),
            reviewer = runtime.for(other);
        const reason = "Finance review" + (mode === "clipped" ? "x".repeat(35000) : "");
        const input = mode === "same words" ? reason : "publish";
        const run = author.run(a, input);
        const wait = (await run.result).waits[0]!;
        await reviewer.decline(wait.id, { reason });
        if (mode === "interrupted") {
            disconnect = true;
            await expect(reviewer.erase()).rejects.toThrow("Connection lost");
        }
        await reviewer.erase();
        const events = await author.runs.events(run.id);
        expect(events.find((e) => e.type === "result")).toMatchObject({ output: "[erased]" });
        const record = await backend.get(scope, run.id);
        expect(record?.state.messages[0]?.content[0]).toMatchObject({ text: input });
        expect(
            record?.state.messages.flatMap((m) => m.content).find((b) => b.type === "tool_result"),
        ).toMatchObject({ content: "[erased]" });
        if (mode !== "same words")
            expect(JSON.stringify([record, events])).not.toContain("Finance review");
        await runtime.close();
    },
);
it("erases clipped thread search results without changing an unrelated tool with a reused provider id", async () => {
    const store = memoryStore();
    const external = { author: scope.user, role: "user", text: "Vendor contact" };
    const model = scriptedModel([
        [toolCall("search_thread", { query: "handover" }, "lookup")],
        [toolCall("directory", {}, "lookup")],
        "Done",
    ]);
    const assistant = agent({
        ...storeAgent,
        model,
        memory: { history: { recent: 1, search: true } },
        tools: [
            tool({
                name: "directory",
                description: "Read the vendor directory",
                input: z.object({}),
                effect: "read",
                async run() {
                    return [external];
                },
            }),
        ],
    });
    const runtime = createRuntime({
        store,
        agents: [assistant],
        authorize: () => true,
        tracePrompts: true,
    });
    try {
        const author = runtime.for(scope),
            reader = runtime.for(other);
        await author.threads.add("desk", {
            text: "Private handover " + "x".repeat(34000),
            audience: "shared",
        });
        await reader.threads.add("desk", { text: "Hello" });
        const run = reader.run(assistant, "Review", { thread: "desk", audience: "shared" });
        expect((await run.result).status).toBe("done");
        expect(JSON.stringify(await reader.runs.events(run.id))).toContain("Private handover");
        await author.erase();
        const record = await store.get(other, run.id);
        const events = await reader.runs.events(run.id);
        expect(JSON.stringify([record, events])).not.toContain("Private handover");
        const results = record?.state.messages
            .flatMap((m) => m.content)
            .filter((b) => b.type === "tool_result");
        expect(results?.map((b) => b.content)).toEqual(["[erased]", JSON.stringify([external])]);
    } finally {
        await runtime.close();
    }
});

it("keeps another author's workspace memory when an account matches the workspace name", async () => {
    const store = memoryStore();
    const bot = agent({
        ...storeAgent,
        model: scriptedModel(["noted"]),
        memory: { memories: "workspace" },
    });
    const runtime = createRuntime({
        store,
        agents: [bot],
        authorize: () => true,
        tracePrompts: true,
    });
    try {
        const note = await runtime
            .for(scope)
            .memory.add({ text: "Office hours", per: "workspace", importance: 1 });
        const client = runtime.for(other);
        const run = client.run(bot, "When are we open?");
        await run.result;
        const before = await client.runs.events(run.id);
        expect(JSON.stringify(before)).toContain(note.text);
        await runtime.for({ workspace: scope.workspace, user: scope.workspace }).erase();
        expect(await client.runs.events(run.id)).toEqual(before);
        expect(await client.memory.list()).toEqual([note]);
    } finally {
        await runtime.close();
    }
});

it("remembers only matching inputs and checks current policy before reuse", async () => {
    const store = memoryStore();
    const send = [toolCall("post", { id: 42 })];
    const a = agent({
        ...storeAgent,
        tools: [post],
        model: scriptedModel([send, "ok", send, "ok", [toolCall("post", { id: 8 })], send, send]),
    });
    const sdk = createRuntime({ agents: [a], scope, store });
    const wait = (await sdk.run(a, "post").result).waits[0]!;
    await expect(sdk.erase()).rejects.toThrow();
    await sdk.approve(wait.id, { remember: true });
    expect((await sdk.run(a, "again").result).status).toBe("done");
    expect((await sdk.run(a, "different").result).status).toBe("waiting");
    const strict = createRuntime({
        agents: [a],
        scope,
        store,
        policy: () => ({ ask: ["send"] }),
    });
    expect((await strict.run(a, "again").result).status).toBe("waiting");
    await sdk.grants.delete((await sdk.grants.list())[0]!.id);
    expect((await sdk.run(a, "again").result).status).toBe("waiting");
});
it("restores child waits under parent constraints and accounts for both models", async () => {
    const store = memoryStore();
    const child = agent({
        name: "publisher",
        guardrails: "allow",
        tools: [post],
        instructions: "Publish",
        model: scriptedModel([[toolCall("post", { id: 42 })], "published"]),
    });
    const model = scriptedModel([[toolCall("ask_publisher", { task: "publish" })], "done"]);
    const parent = agent({ ...storeAgent, model, subagents: [child] });
    const config = { scope, agents: [parent], store };
    const run = createRuntime(config).run(parent, "post");
    const wait = (await run.result).waits[0]!;
    expect(wait.run).toBe(run.id);
    const sdk = createRuntime(config);
    const answer = await sdk.approve(wait.id);
    expect(answer.result).toMatchObject({ text: "done", usage: { input: 4 } });
    expect(JSON.stringify(model.requests[1])).toContain("published");
    expect(
        (await sdk.runs.events(run.id)).some((e) => e.parent === run.id && e.type === "result"),
    ).toBe(true);
    expect(await sdk.waits.list()).toEqual([]);
});
it("routes named turns to the holder and records a transfer to a person", async () => {
    const specialist = agent({
        name: "returns",
        instructions: "Review",
        handoffs: [person("support")],
        model: scriptedModel([[toolCall("handoff", { to: "support", note: "needs review" })]]),
    });
    const a = agent({
        ...storeAgent,
        handoffs: [specialist],
        model: scriptedModel([[toolCall("handoff", { to: "returns", note: "return request" })]]),
    });
    const sdk = createRuntime({ scope, agents: [a] });
    await sdk.run(a, "return it", { thread: "dm" }).result;
    expect((await sdk.threads.get("dm"))?.holder).toBe("returns");
    await sdk.run(a.name, "yes", { thread: "dm" }).result;
    expect((await sdk.threads.get("dm"))?.handedOff).toBe("support");
});
it("journals workflow delegation through an approval", async () => {
    const a = agent({
        ...storeAgent,
        model: scriptedModel([[toolCall("post", { id: 42 })], "posted"]),
        tools: [post],
    });
    const flow = workflow({
        name: "shipment",
        input: z.string(),
        run: (ctx, text) => ctx.agent(a, text),
    });
    const sdk = createRuntime({ scope, agents: [a], workflows: [flow] });
    const wait = (await sdk.run(flow, "order").result).waits[0]!;
    expect((await sdk.approve(wait.id)).result?.output).toBe("posted");
});

it("accepts the memory shorthand and expires grants by workspace policy", async () => {
    const model = scriptedModel(["ok", [toolCall("post", { id: 1 })], "ok"]);
    const a = agent({ ...storeAgent, model, tools: [post], memory: "user" });
    const sdk = createRuntime({ scope, agents: [a], policy: () => ({ grantsExpire: "2d" }) });
    await sdk.memory.add({ text: "Ship to Toronto" });
    await sdk.run(a, "Toronto").result;
    expect(model.requests[0]?.system).toContain("Ship to Toronto");
    const wait = (await sdk.run(a, "post").result).waits[0]!;
    await sdk.approve(wait.id, { remember: true });
    const left = Date.parse((await sdk.grants.list())[0]!.expires) - Date.now();
    expect(left).toBeGreaterThan(86400000);
    expect(left).toBeLessThanOrEqual(2 * 86400000);
});

it("checks model memory writes and refuses personal memory tools on shared threads", async () => {
    const model = scriptedModel([
        [toolCall("add_memory", { text: "Ship to Toronto" })],
        "saved",
        [toolCall("search_memories", { query: "Toronto" })],
        "found",
        [toolCall("list_memories", {})],
        "private",
    ]);
    const a = agent({ ...storeAgent, model, memory: { memories: { per: "user", tools: true } } });
    const sdk = createRuntime({ scope, agents: [a], authorize: () => true });
    const first = sdk.run(a, "remember");
    const wait = (await first.result).waits[0]!;
    expect(await sdk.memory.list()).toEqual([]);
    await sdk.approve(wait.id);
    expect((await sdk.runs.events(first.id)).some((e) => e.type === "memory")).toBe(true);
    await sdk.run(a, "search").result;
    expect(JSON.stringify(model.requests[3])).toContain("Toronto");
    await sdk.run(a, "list", { thread: "channel", audience: "shared" }).result;
    expect(JSON.stringify(model.requests[5])).not.toContain("Toronto");
});

it("rechecks shared write access after a wait and restricts direct entry points", async () => {
    let writable = true;
    const specialist = agent({
        ...storeAgent,
        tools: [post],
        model: scriptedModel([[toolCall("post", { id: 42 })]]),
    });
    const parent = agent({
        name: "parent",
        instructions: "help",
        model: scriptedModel([[toolCall("ask_orders", { task: "post" })]]),
        subagents: [specialist],
    });
    const sdk = createRuntime({
        agents: [parent],
        scope,
        authorize: (_, access) => !access.write || writable,
    });
    expect(() => sdk.run(specialist, "post")).toThrow("isn't registered");
    const wait = (await sdk.run(parent, "post", { thread: "shared", audience: "shared" }).result)
        .waits[0]!;
    writable = false;
    expect((await sdk.approve(wait.id)).result?.status).toBe("failed");
    expect((await sdk.runs.events(wait.run)).some((e) => e.type === "result")).toBe(false);
});
it.each(["current", "older"])(
    "erases only the matching copy of identical assistant replies in a %s snapshot",
    async (version) => {
        const store = memoryStore();
        const a = agent({
            ...storeAgent,
            model: scriptedModel(["Same answer", "Same answer", "Summary"]),
        });
        const rt = createRuntime({ store, agents: [a], authorize: () => true, tracePrompts: true });
        const room = { thread: "billing", audience: "shared" } as const;
        try {
            await rt.for(scope).run(a, "First request", room).result;
            await rt.for(other).run(a, "Second request", room).result;
            const run = rt.for(other).run(a, "Summarize", room);
            await run.result;
            if (version === "older") {
                const snapshot = (await store.get(other, run.id))!;
                delete snapshot.history;
                expect(await store.save(snapshot)).toBe(true);
            }
            await rt.for(scope).erase();
            const state = (await store.get(other, run.id))!.state;
            const prompt = (await rt.for(other).runs.events(run.id)).find(
                (e) => e.type === "prompt",
            );
            const replies = [
                { type: "text", text: "[erased]" },
                { type: "text", text: "Same answer" },
            ];
            for (const messages of [state.messages, prompt?.messages]) {
                expect(
                    messages
                        ?.filter((m) => m.role === "assistant")
                        .flatMap((m) => m.content)
                        .slice(0, 2),
                ).toEqual(replies);
            }
        } finally {
            await rt.close();
        }
    },
);
