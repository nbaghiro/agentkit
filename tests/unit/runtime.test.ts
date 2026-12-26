import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";
import {
    agent,
    workflow,
    createRuntime,
    tool,
    plugin,
    allow,
    ask,
    askUser,
    block,
    change,
    memoryStore,
    ToolError,
    AgentkitError,
    ModelError,
    type ModelProvider,
    type ModelRequest,
    type Policy,
    type RunEvent,
} from "../../sdk/src/runtime.ts";
import { scriptedModel, toolCall } from "../../sdk/src/testing.ts";

const scope = { workspace: "w", user: "maya" };
const other = { workspace: "w", user: "lee" };
const base = { name: "assistant", instructions: "Help with orders." };
const input = z.object({ id: z.number().positive() });
function fixture() {
    const writes: string[] = [];
    const post = tool({
        name: "post",
        description: "Post update",
        input,
        effect: "send",
        async run({ id }, ctx) {
            writes.push(ctx.user + ":" + id);
            ctx.progress({ id });
            return { id };
        },
    });
    return { writes, post };
}
const write = () => [toolCall("post", { id: 42 })];

describe("runtime scope", () => {
    it("distinguishes shared and bound interfaces in TypeScript and JavaScript", () => {
        const shared = createRuntime({});
        const fixed = createRuntime({ scope });
        expect("run" in shared).toBe(false);
        expect("for" in fixed).toBe(false);
        // JavaScript callers get the checks that tests/sdk-consumer/type-cases.ts proves in types.
        expect(() => createRuntime({ scope: { workspace: "w" } as never })).toThrow("Scope");
        expect(() => shared.for({ user: "maya" } as never)).toThrow("Scope");
        expect(() => shared.for({ ...scope, user: " " })).toThrow();
        expect(() => fixed.run("missing", "hi")).toThrow("Unknown agent");
        expect(() => fixed.run("missing", "hi", { ...other, thread: "t" })).toThrow("override");
        expect(() => fixed.approve("wait", { by: "lee" } as never)).toThrow("override");
    });
    it("validates names and roles on startup", () => {
        const { post } = fixture();
        const a = agent({ ...base, model: "fast" });
        expect(() => createRuntime({ agents: [a] })).toThrow("Unknown model role");
        const config = { models: { fast: scriptedModel([]) } };
        expect(() => createRuntime({ ...config, agents: [a, a] })).toThrow("Duplicate agent");
        expect(() => createRuntime({ ...config, agents: [{ ...a, tools: [post, post] }] })).toThrow(
            "Duplicate tool name \"post\" in agent \"assistant\"",
        );
        expect(() =>
            createRuntime({ ...config, agents: [{ ...a, limits: { steps: -1 } }] }),
        ).toThrow("step limit");
    });
    it("binds a workspace client with no run and no personal data", async () => {
        const { post } = fixture();
        const a = agent({ ...base, tools: [post], model: scriptedModel([write(), write()]) });
        const runtime = createRuntime({ agents: [a] });
        const workspace = runtime.workspace("w");
        for (const key of ["run", "on", "grants", "export", "erase"])
            expect(key in workspace).toBe(false);
        expect(() => runtime.workspace(" ")).toThrow("Scope");
        expect(() => runtime.for({ workspace: "w" } as never)).toThrow("Scope");
        expect(() => runtime.for({ workspace: "w", user: "" })).toThrow("Scope");
        expect(() => runtime.for({ workspace: "w", role: "admin" } as never)).toThrow("Scope");
        const maya = runtime.for(scope);
        const lee = runtime.for(other);
        await maya.memory.add({ text: "Maya's private address", importance: 1 });
        const shared = await workspace.memory.add({ text: "Ships from Calgary" });
        await workspace.memory.add({ per: "agent", owner: "assistant", text: "Be brief" });
        await expect(workspace.memory.add({ per: "user" } as never)).rejects.toThrow();
        expect((await workspace.memory.list()).map((m) => m.text)).toEqual([
            "Ships from Calgary",
            "Be brief",
        ]);
        await workspace.memory.update(shared.id, { text: "Ships from Toronto" });
        expect((await workspace.memory.search({ query: "Toronto" }))[0]?.id).toBe(shared.id);
        await workspace.memory.delete(shared.id);
        const run = maya.run(a, "send");
        await run.result;
        await lee.run(a, "send").result;
        expect(await workspace.runs.list()).toHaveLength(2);
        expect(await maya.runs.list()).toHaveLength(1);
        // A person's run shows its metadata only: no text, events or wait input.
        const overview = await workspace.runs.get(run.id);
        expect(overview).toMatchObject({ user: "maya" });
        expect(overview).not.toHaveProperty("result");
        expect(await workspace.runs.events(run.id)).toEqual([]);
        const [wait] = await workspace.waits.list();
        expect(wait).not.toHaveProperty("input");
        expect(await workspace.waits.get(wait!.id)).toEqual(wait);
        expect(await workspace.waits.list()).toHaveLength(2);
        await expect(workspace.approve(wait!.id)).rejects.toThrow("not yours");
        expect((await workspace.usage()).input).toBe(2);
        expect(await workspace.threads.list()).toEqual([]);
        await expect(workspace.schedules.add(a, { every: "1h", input: "x" })).rejects.toThrow(
            "durable",
        );
    });
    it("copies session IDs, filters events and isolates histories across concurrent scopes", async () => {
        const session = { ...scope };
        const model = scriptedModel(["one", "two", "three", "four"]);
        const a = agent({ ...base, model });
        const runtime = createRuntime({ agents: [a] });
        const client = runtime.for(session);
        session.user = "changed";
        const seen: RunEvent[] = [];
        const off = client.on("done", (e) => seen.push(e));
        const clients = [
            client,
            runtime.for(other),
            runtime.for({ ...scope, workspace: "another" }),
        ];
        const runs = clients.map((c, i) => c.run(a, "input" + i, { thread: "shared-id" }));
        await Promise.all(runs.map((r) => r.result));
        off();
        expect(seen.map((e) => e.run)).toEqual([runs[0]!.id]);
        expect(await runtime.for(scope).runs.list()).toHaveLength(1);
        for (const [i, c] of clients.entries()) {
            expect(await c.threads.messages("shared-id")).toMatchObject([
                { text: "input" + i },
                { role: "assistant" },
            ]);
            expect(await c.usage()).toMatchObject({ input: 1, output: 1 });
            expect(await c.runs.get(runs[(i + 1) % 3]!.id)).toBeUndefined();
        }
        await client.run("assistant", "more").result;
        expect(seen).toHaveLength(1);
    });
    it("queues a private thread and sends the previous answer as context", async () => {
        const model = scriptedModel(["first", "second"]);
        const a = agent({ ...base, model });
        const c = createRuntime({ agents: [a], scope });
        const r1 = c.run(a, "one", { thread: "id" });
        const r2 = c.run(a, "two", { thread: "id" });
        await Promise.all([r1.result, r2.result]);
        expect(model.requests[1]?.messages.map((m) => m.content[0])).toMatchObject([
            { text: "one" },
            { text: "first" },
            { text: "two" },
        ]);
        expect(await c.threads.list()).toEqual([{ id: "id" }]);
    });
});

describe("execution and waits", () => {
    it("restores a paused batch and revalidates edited arguments before executing", async () => {
        const { post, writes } = fixture();
        const a = agent({ ...base, tools: [post], model: scriptedModel([write(), "sent"]) });
        const config = { scope, store: memoryStore(), agents: [a] };
        const c = createRuntime(config);
        const r = c.run(a, "send");
        const wait = (await r.result).waits[0]!;
        const d = createRuntime(config);
        await expect(d.answer(wait.id, "yes")).rejects.toThrow("Wrong");
        await expect(d.approve(wait.id, { edits: { id: -1 } })).rejects.toThrow(
            "Invalid approval edits",
        );
        expect(await d.waits.get(wait.id)).toEqual(wait);
        const review = await d.approve(wait.id, { edits: { id: 77 } });
        expect(writes).toEqual([]);
        expect(review.result?.waits[0]?.input).toEqual({ id: 77 });
        const next = review.result!.waits[0]!;
        expect((await d.approve(next.id)).result?.status).toBe("done");
        expect(writes).toEqual(["maya:77"]);
        expect((await d.runs.events(r.id)).some((e) => e.type === "progress")).toBe(true);
    });
    it("executes each call once across a question and a missing connection", async () => {
        let linked = false;
        const lookup = tool({
            name: "lookup",
            input,
            description: "Read",
            effect: "read",
            connection: "crm",
            async run(_, ctx) {
                return ctx.credential ? "connected" : "missing";
            },
        });
        const model = scriptedModel([
            [
                toolCall("ask_user", { question: "Which?" }, "q"),
                toolCall("lookup", { id: 5 }, "read"),
            ],
            "found",
        ]);
        const a = agent({ ...base, tools: [askUser, lookup], model });
        const c = createRuntime({
            scope,
            agents: [a],
            credentials: async () => (linked ? "credential" : undefined),
        });
        const r = c.run(a, "check");
        const q = (await r.result).waits[0]!;
        expect(q.kind).toBe("question");
        expect(await c.waits.get("")).toBeUndefined();
        await expect(c.answer(q.id, 123n)).rejects.toMatchObject({ code: "invalid_input" });
        expect((await c.waits.get(q.id))?.status).toBe("open");
        const second = (await c.answer(q.id, "account 5")).result!.waits[0]!;
        expect(second.kind).toBe("connection");
        linked = true;
        expect((await c.answer(second.id)).result?.text).toBe("found");
        expect(model.requests[1]?.messages.at(-1)?.content).toMatchObject([
            { content: "account 5" },
            { content: "connected" },
        ]);
    });
    it("blocks denied, malformed and unknown calls without a write or an approval", async () => {
        const { post, writes } = fixture();
        const model = scriptedModel([
            [...write(), toolCall("post", { id: -5 }, "bad"), toolCall("unknown", {}, "other")],
            "no",
        ]);
        const a = agent({ ...base, tools: [post], guardrails: "allow", model });
        const c = createRuntime({ scope, agents: [a], policy: () => ({ block: ["send"] }) });
        expect((await c.run(a, "send").result).text).toBe("no");
        expect(writes).toEqual([]);
        expect(model.requests[1]?.messages.at(-1)?.content).toMatchObject([
            { is_error: true },
            { is_error: true },
            { is_error: true },
        ]);
    });
    it("honors plugin guardrails even when observers fail", async () => {
        const { post, writes } = fixture();
        const guard = plugin({
            name: "review",
            guardrails: { beforeTool: () => ask() },
            on: {
                "*": () => {
                    throw new Error("observer");
                },
            },
        });
        const model = scriptedModel([write(), "done"]);
        const a = agent({
            ...base,
            guardrails: { tools: { post: "allow" }, beforeTool: () => allow() },
            model,
            tools: [post],
        });
        const c = createRuntime({ agents: [a], scope, plugins: [guard] });
        const wait = (await c.run(a, "send").result).waits[0]!;
        expect(writes).toEqual([]);
        await c.approve(wait.id);
        expect(writes).toHaveLength(1);
    });
    it("rechecks transformed input and prevents infinite rewrites", async () => {
        const { post, writes } = fixture();
        let n = 0;
        const rewrites = [block("No"), change({ id: -1 }), () => change({ id: ++n })];
        for (const decision of rewrites) {
            const model = scriptedModel([write(), "safe"]);
            const a = agent({
                ...base,
                guardrails: {
                    tools: { post: "allow" },
                    beforeTool: () => (typeof decision === "function" ? decision() : decision),
                },
                model,
                tools: [post],
            });
            expect((await createRuntime({ agents: [a], scope }).run(a, "test").result).text).toBe(
                "safe",
            );
            expect(model.requests[1]?.messages.at(-1)?.content[0]).toMatchObject({
                is_error: true,
            });
        }
        expect(writes).toEqual([]);
    });
    it("settles a change hook that returns the value the call already has", async () => {
        const { post, writes } = fixture();
        const events: RunEvent[] = [];
        // A typical redaction hook: idempotent, and it returns change every time.
        const redact = (call: { input: unknown }) =>
            change({ id: Math.min(9, (call.input as { id: number }).id) });
        const model = scriptedModel([write(), "sent"]);
        const a = agent({
            ...base,
            guardrails: { tools: { post: "allow" }, beforeTool: redact },
            model,
            tools: [post],
        });
        const c = createRuntime({ agents: [a], scope });
        c.on("call", (e) => events.push(e));
        expect((await c.run(a, "send").result).text).toBe("sent");
        expect(writes).toEqual(["maya:9"]);
        await vi.waitFor(() => expect(events).toHaveLength(1));
        // The call event holds the input the checks let through, not the model's raw input.
        expect(events[0]).toMatchObject({ type: "call", input: { id: 9 } });

        const child = agent({
            name: "writer",
            instructions: "Write",
            model: scriptedModel(["ok"]),
        });
        const parent = agent({
            ...base,
            model: scriptedModel([[toolCall("ask_writer", { task: "draft" })], "done"]),
            subagents: [child],
            guardrails: { beforeTool: (call) => change({ ...(call.input as object) }) },
        });
        const p = createRuntime({ agents: [parent], scope });
        expect((await p.run(parent, "go").result).text).toBe("done");
    });
    it("retries reads with a stable key, redacts thrown errors, and never retries unsafe writes", async () => {
        const attempts: string[] = [];
        const read = tool({
            name: "read",
            description: "read",
            input,
            effect: "read",
            async run(_, ctx) {
                attempts.push(ctx.callId);
                if (attempts.length === 1) throw new Error("private");
                return { id: 1, secret: "hidden" };
            },
            toModel: (value) => value.id,
        });
        const post = tool({
            name: "post",
            description: "send",
            input,
            async run(_, ctx) {
                attempts.push(ctx.callId);
                throw new Error("secret");
            },
        });
        const fail = tool({
            name: "fail",
            description: "fail",
            input,
            effect: "read",
            async run() {
                throw new ToolError("not found");
            },
        });
        const model = scriptedModel([
            [toolCall("read", { id: 42 }, "r"), ...write(), toolCall("fail", { id: 42 }, "f")],
            "ok",
        ]);
        const a = agent({ ...base, tools: [read, post, fail], model, guardrails: "allow" });
        await createRuntime({ agents: [a], scope }).run(a, "read").result;
        expect(attempts).toHaveLength(3);
        expect(attempts[0]).toEqual(attempts[1]);
        expect(model.requests[1]?.messages.at(-1)?.content).toMatchObject([
            { content: "1" },
            { content: "Tool failed" },
            { content: "not found" },
        ]);
    });
    it("streams events and validates structured output after provider fallback", async () => {
        const model = scriptedModel(["{\"ok\":true}"]);
        const a = agent({
            ...base,
            model: ["first", model],
            output: z.object({ ok: z.boolean() }),
        });
        const c = createRuntime({
            agents: [a],
            scope,
            models: { first: scriptedModel([new Error("offline")]) },
        });
        const r = c.run(a, "go");
        const events = [];
        for await (const event of r) events.push(event);
        expect(events.map((e) => e.type)).toEqual(["start", "error", "step", "text", "done"]);
        expect(await r.result).toMatchObject({ status: "done", output: { ok: true } });
    });
    it("only publishes the valid structured reply after a correction", async () => {
        const a = agent({
            ...base,
            model: scriptedModel(["bad", "{\"ok\":true}"]),
            output: z.object({ ok: z.boolean() }),
        });
        const c = createRuntime({ agents: [a], scope });
        const r = c.run(a, "go");
        const text = [];
        for await (const e of r) if (e.type === "text") text.push(e.delta);
        expect(text).toEqual(["{\"ok\":true}"]);
        expect((await c.runs.events(r.id)).filter((e) => e.type === "text")).toMatchObject([
            { delta: "{\"ok\":true}" },
        ]);
        await c.close();
    });
    it("fails a run with structured output when the model's text isn't JSON twice", async () => {
        const model = scriptedModel(["Sure, it's fine.", "{\"ok\":\"yes\"}"]);
        const a = agent({ ...base, model, output: z.object({ ok: z.boolean() }) });
        const r = createRuntime({ agents: [a], scope }).run(a, "go");
        expect(await r.result).toMatchObject({
            status: "failed",
            code: "invalid_output",
            error: expect.stringContaining("ok:"),
        });
        expect(model.requests[1]?.messages.at(-1)?.content).toMatchObject([
            { text: expect.stringContaining("Expected JSON only") },
        ]);
    });
    it("cancels an active stream without rejecting the result", async () => {
        const model: ModelProvider = {
            id: "slow",
            async *stream(_, signal) {
                yield { type: "text", delta: "partial" };
                await new Promise((resolve) =>
                    signal.addEventListener("abort", resolve, { once: true }),
                );
            },
        };
        const a = agent({ ...base, model });
        const r = createRuntime({ scope, agents: [a] }).run(a, "start");
        let stopping: Promise<void> | undefined;
        for await (const e of r) if (e.type === "text") stopping = r.stop();
        await stopping;
        expect((await r.result).status).toBe("stopped");
    });
});

describe("lifecycle and disclosure", () => {
    it("cancels a persisted wait and tells a late click it was settled", async () => {
        const { post, writes } = fixture();
        const a = agent({ ...base, tools: [post], model: scriptedModel([write()]) });
        const c = createRuntime({ agents: [a], scope });
        const r = c.run(a, "send");
        const wait = (await r.result).waits[0]!;
        await r.stop("cancelled");
        expect(await c.waits.list()).toEqual([]);
        expect((await c.runs.get(r.id))?.status).toBe("stopped");
        expect(await c.approve(wait.id)).toEqual({
            status: "already",
            run: r.id,
            settled: "cancelled",
            by: "maya",
        });
        expect(writes).toEqual([]);
    });
    it("expires an unanswered wait without executing the tool", async () => {
        vi.useFakeTimers();
        try {
            const { post, writes } = fixture();
            const model = scriptedModel([write(), "Timed out."]);
            const a = agent({ ...base, tools: [post], model });
            const c = createRuntime({ agents: [a], scope, policy: () => ({ waitsExpire: "10s" }) });
            const run = c.run(a, "send");
            expect((await run.result).status).toBe("waiting");
            await vi.advanceTimersByTimeAsync(10000);
            expect(await c.waits.list()).toEqual([]);
            expect((await c.runs.get(run.id))?.result?.text).toBe("Timed out.");
            expect(writes).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });
    it("withholds blocked results and raw text from observers until a reply check passes", async () => {
        const { post } = fixture();
        const model = scriptedModel([write(), "private draft"]);
        const a = agent({
            ...base,
            tools: [post],
            model,
            guardrails: {
                tools: { post: "allow" },
                afterTool: () => block("Result hidden"),
                beforeReply: () => change("public"),
            },
        });
        const c = createRuntime({ scope, agents: [a] });
        const run = c.run(a, "write");
        expect((await run.result).text).toBe("public");
        expect(model.requests[1]?.messages.at(-1)?.content[0]).toMatchObject({
            content: "Result hidden",
        });
        expect(JSON.stringify(await c.runs.events(run.id))).not.toContain("private draft");
    });
    it("blocks unsafe replies and blocks a run before contacting the provider", async () => {
        const model = scriptedModel(["draft"]);
        const a = agent({ ...base, model, guardrails: { beforeReply: () => block("private") } });
        const c = createRuntime({
            scope,
            agents: [a],
            plugins: [
                plugin({
                    name: "tenant",
                    prompt: { system: (s) => s.workspace, turn: (s) => s.user },
                }),
            ],
        });
        const r = c.run(a, "read");
        expect(await r.result).toMatchObject({ status: "stopped", text: "" });
        // The system prompt stays fixed for the run; the per-turn text joins the user's message.
        expect(model.requests[0]?.system.endsWith("\nw")).toBe(true);
        expect(model.requests[0]?.messages.at(-1)?.content).toContainEqual({
            type: "text",
            text: "maya",
        });
        expect((await c.runs.events(r.id)).some((e) => e.type === "text")).toBe(false);
        const denied = createRuntime({
            agents: [a],
            scope,
            plugins: [
                plugin({ name: "open", beforeRun: () => allow() }),
                plugin({ name: "deny", beforeRun: async () => block("disabled") }),
            ],
        });
        expect((await denied.run(a, "hello").result).status).toBe("stopped");
        expect(model.requests).toHaveLength(1);
    });
    it("reports failures without disclosing provider details or rejecting run.result", async () => {
        const a = agent({ ...base, model: scriptedModel([new Error("private bill")]) });
        const c = createRuntime({ scope, agents: [a] });
        const r = c.run(a, "go");
        await expect(r.result).resolves.toMatchObject({ status: "failed" });
        expect(JSON.stringify(await c.runs.events(r.id))).not.toContain("private bill");
        const offline = createRuntime({
            scope,
            agents: [a],
            store: {
                ...memoryStore(),
                async save() {
                    throw new Error("offline");
                },
            },
        });
        await expect(offline.run(a, "offline").result).resolves.toMatchObject({ status: "failed" });
    });
});

describe("guardrails", () => {
    const lookup = tool({
        name: "lookup",
        description: "Read",
        input,
        effect: "read",
        async run({ id }) {
            return { id, note: "secret" };
        },
    });
    it("takes each tool's level from its effect, one word or the tools list", async () => {
        const { post, writes } = fixture();
        const calls = () => [toolCall("lookup", { id: 1 }, "l"), ...write()];
        const run = async (guardrails?: Parameters<typeof agent>[0]["guardrails"]) => {
            const a = agent({
                ...base,
                tools: [lookup, post],
                model: scriptedModel([calls(), "ok"]),
                ...(guardrails ? { guardrails } : {}),
            });
            const result = await createRuntime({ agents: [a], scope }).run(a, "go").result;
            return [result.status, result.waits[0]?.tool];
        };
        expect(await run()).toEqual(["waiting", "post"]);
        expect(await run("ask")).toEqual(["waiting", "lookup"]);
        expect(await run("allow")).toEqual(["done", undefined]);
        expect(writes).toEqual(["maya:42"]);
        expect(await run({ tools: { post: "block" } })).toEqual(["done", undefined]);
        expect(await run({ tools: { post: { askAbove: { id: 50 } } } })).toEqual([
            "done",
            undefined,
        ]);
        expect(await run({ tools: { post: { askAbove: { id: 10 } } } })).toEqual([
            "waiting",
            "post",
        ]);
        expect(await run({ tools: { lookup: "ask", post: "allow" } })).toEqual([
            "waiting",
            "lookup",
        ]);
        expect(writes).toEqual(["maya:42", "maya:42"]);
    });
    it("rejects unknown guardrail shapes at startup", () => {
        const model = scriptedModel([]);
        for (const guardrails of [
            "act",
            { default: "allow" },
            { tools: { post: { level: "allow" } } },
            { tools: { post: "read" } },
            { call: () => allow() },
            { tools: { post: { approvers: " " } } },
        ])
            expect(() =>
                createRuntime({ agents: [agent({ ...base, model, guardrails } as never)] }),
            ).toThrow();
    });
    it("lets a person review a tool's output before the model sees it", async () => {
        for (const approve of [true, false]) {
            const model = scriptedModel([[toolCall("lookup", { id: 7 })], "ok"]);
            const a = agent({
                ...base,
                tools: [lookup],
                model,
                guardrails: { afterTool: (output) => (approve ? ask() : change(output)) },
                plugins: [plugin({ name: "review", guardrails: { afterTool: () => ask() } })],
            });
            const c = createRuntime({ agents: [a], scope });
            const wait = (await c.run(a, "go").result).waits[0]!;
            expect(wait).toMatchObject({ review: "output", input: { id: 7, note: "secret" } });
            await expect(c.approve(wait.id, { edits: { id: 8 } })).rejects.toThrow("edited");
            const answer = approve ? await c.approve(wait.id) : await c.decline(wait.id);
            expect(answer.result?.status).toBe("done");
            expect(model.requests[1]?.messages.at(-1)?.content[0]).toMatchObject(
                approve
                    ? { content: JSON.stringify({ id: 7, note: "secret" }), is_error: false }
                    : { content: "Declined", is_error: true },
            );
        }
    });
    it.each(["removed", "changed"])(
        "keeps internal receipt fields private when a reviewed tool is %s",
        async (mode) => {
            const store = memoryStore();
            const invoice = tool({
                name: "invoice",
                description: "Read invoice",
                effect: "read",
                input,
                async run({ id }) {
                    return { id, internal: "private memo" };
                },
                toModel: (value) => value.id,
            });
            const original = agent({
                ...base,
                tools: [invoice],
                model: scriptedModel([[toolCall("invoice", { id: 7 })]]),
                guardrails: { afterTool: () => ask() },
            });
            const first = createRuntime({ scope, store, agents: [original] });
            const run = first.run(original, "read");
            const wait = (await run.result).waits[0]!;
            await first.close();
            const model = scriptedModel(["done"]);
            const replacement = agent({
                ...base,
                model,
                tools: mode === "removed" ? [] : [{ ...invoice, toModel: () => "private memo" }],
            });
            const next = createRuntime({ scope, store, agents: [replacement] });
            const answer = await next.approve(wait.id);
            if (mode === "removed") expect(answer.result?.code).toBe("replay_mismatch");
            else
                expect(model.requests[0]?.messages.at(-1)?.content[0]).toMatchObject({
                    content: "7",
                });
            expect(JSON.stringify(model.requests)).not.toContain("private memo");
            expect(
                JSON.stringify((await next.runs.events(run.id)).filter((e) => e.type === "result")),
            ).not.toContain("private memo");
            await next.close();
        },
    );
    it("blocks a reviewed output when any hook blocks", async () => {
        const model = scriptedModel([[toolCall("lookup", { id: 7 })], "ok"]);
        const a = agent({
            ...base,
            tools: [lookup],
            model,
            guardrails: { afterTool: () => ask() },
            plugins: [plugin({ name: "deny", guardrails: { afterTool: () => block("Hidden") } })],
        });
        expect((await createRuntime({ agents: [a], scope }).run(a, "go").result).status).toBe(
            "done",
        );
        expect(model.requests[1]?.messages.at(-1)?.content[0]).toMatchObject({
            content: "Hidden",
        });
    });
    it("holds a reply for review and sends it only when approved", async () => {
        for (const approve of [true, false]) {
            const a = agent({
                ...base,
                model: scriptedModel(["draft"]),
                guardrails: { beforeReply: async (text) => (text ? ask() : allow()) },
                plugins: [
                    plugin({
                        name: "edit",
                        guardrails: { beforeReply: (text) => change(text + "!") },
                    }),
                ],
            });
            const c = createRuntime({ agents: [a], scope });
            const run = c.run(a, "go", { thread: "t" });
            const first = await run.result;
            expect(first.status).toBe("waiting");
            expect(first.waits[0]).toMatchObject({ review: "reply", input: "draft!" });
            expect(JSON.stringify(await c.runs.events(run.id))).not.toContain("\"text\"");
            const answer = approve
                ? await c.approve(first.waits[0]!.id)
                : await c.decline(first.waits[0]!.id);
            expect(answer.result).toMatchObject(
                approve ? { status: "done", text: "draft!" } : { status: "stopped", text: "" },
            );
            const messages = await c.threads.messages("t");
            expect(messages.map((m) => m.text)).toEqual(approve ? ["go", "draft!"] : ["go"]);
            const checks = (await c.runs.events(run.id)).filter((e) => e.type === "check");
            expect(checks).toMatchObject([{ stage: "beforeReply", decision: "ask" }]);
        }
    });
    it("lets guardrails name subagent and handoff tools, which run by default", async () => {
        const tasks: string[] = [];
        const writer = () =>
            agent({
                name: "writer",
                instructions: "Write",
                model: {
                    ...scriptedModel(["child done"]),
                    async *stream(request, signal) {
                        const text = request.messages[0]?.content[0];
                        tasks.push(text?.type === "text" ? text.text : "");
                        yield* scriptedModel(["child done"]).stream(request, signal);
                    },
                },
            });
        const parent = (
            guardrails?: Parameters<typeof agent>[0]["guardrails"],
            policy: Policy = { ask: ["write"] },
        ) => {
            const model = scriptedModel([[toolCall("ask_writer", { task: "draft" })], "done"]);
            const a = agent({
                ...base,
                model,
                subagents: [writer()],
                ...(guardrails ? { guardrails } : {}),
            });
            return {
                a,
                model,
                c: createRuntime({ agents: [a], scope, policy: () => policy }),
            };
        };
        const free = parent();
        expect((await free.c.run(free.a, "go").result).text).toBe("done");
        expect(tasks).toEqual(["draft"]);
        // Company policy covers delegation as a read.
        const covered = parent(undefined, { ask: ["read"] });
        expect((await covered.c.run(covered.a, "go").result).waits[0]).toMatchObject({
            tool: "ask_writer",
            effect: "read",
        });
        const barred = parent(undefined, { block: ["read"] });
        await barred.c.run(barred.a, "go").result;
        expect(barred.model.requests[1]?.messages.at(-1)?.content[0]).toMatchObject({
            content: "Blocked by policy",
        });
        expect(tasks).toEqual(["draft"]);

        const asked = parent({ tools: { ask_writer: { approvers: "editors" } } });
        expect((await asked.c.run(asked.a, "go").result).text).toBe("done");
        const gated = parent({ tools: { ask_writer: "ask" } });
        const wait = (await gated.c.run(gated.a, "go").result).waits[0]!;
        expect(wait).toMatchObject({
            tool: "ask_writer",
            kind: "approval",
            input: { task: "draft" },
        });
        expect(tasks).toHaveLength(2);
        expect((await gated.c.approve(wait.id)).result?.text).toBe("done");
        expect(tasks).toHaveLength(3);

        const declined = parent("ask");
        const second = (await declined.c.run(declined.a, "go").result).waits[0]!;
        await declined.c.decline(second.id, { reason: "Not now" });
        expect(declined.model.requests[1]?.messages.at(-1)?.content[0]).toMatchObject({
            content: "Not now",
            is_error: true,
        });

        const blocked = parent({ tools: { ask_writer: "block" } });
        await blocked.c.run(blocked.a, "go").result;
        expect(blocked.model.requests[1]?.messages.at(-1)?.content[0]).toMatchObject({
            content: "Blocked by guardrails",
        });
        expect(tasks).toHaveLength(3);

        const changed = parent({
            beforeTool: (call) =>
                call.name === "ask_writer" && (call.input as { task: string }).task === "draft"
                    ? change({ task: "edited" })
                    : allow(),
        });
        const reviewed = plugin({
            name: "review",
            guardrails: { beforeTool: (call) => (call.name === "ask_writer" ? ask() : allow()) },
        });
        const c = createRuntime({ agents: [changed.a], scope, plugins: [reviewed] });
        const edited = (await c.run(changed.a, "go").result).waits[0]!;
        expect(edited.input).toEqual({ task: "edited" });
        await c.approve(edited.id);
        expect(tasks.at(-1)).toBe("edited");
    });
    it("asks before a handoff named in guardrails", async () => {
        const returns = agent({
            name: "returns",
            instructions: "Review",
            model: scriptedModel([]),
        });
        const model = scriptedModel([
            [toolCall("handoff", { to: "returns", note: "return request" })],
            "kept",
        ]);
        const a = agent({
            ...base,
            model,
            handoffs: [returns],
            guardrails: { tools: { handoff: "ask" } },
        });
        const c = createRuntime({ agents: [a], scope });
        const wait = (await c.run(a, "return it", { thread: "dm" }).result).waits[0]!;
        expect(wait.tool).toBe("handoff");
        expect((await c.threads.get("dm"))?.holder).toBeUndefined();
        await c.approve(wait.id);
        expect((await c.threads.get("dm"))?.holder).toBe("returns");
    });
    it("reviews a subagent's reply before the parent sees it", async () => {
        const child = agent({
            name: "writer",
            instructions: "Write",
            model: scriptedModel(["child draft"]),
            guardrails: { beforeReply: () => ask() },
        });
        const model = scriptedModel([[toolCall("ask_writer", { task: "write" })], "done"]);
        const parent = agent({ ...base, model, subagents: [child] });
        const c = createRuntime({ agents: [parent], scope });
        const wait = (await c.run(parent, "go").result).waits[0]!;
        expect(wait).toMatchObject({ review: "reply", input: "child draft" });
        expect((await c.approve(wait.id)).result?.text).toBe("done");
        expect(JSON.stringify(model.requests[1])).toContain("child draft");
    });
});

describe("workflow", () => {
    it("runs steps once through a question, decision and guarded write", async () => {
        const { post, writes } = fixture();
        const visited: string[] = [];
        const flow = workflow({
            name: "review",
            input,
            async run(ctx, { id }) {
                const key = ctx.id();
                const at = ctx.now().toISOString();
                const loaded = await ctx.step("load", async () => {
                    visited.push(key);
                    return { id, at };
                });
                const owner = await ctx.ask("Who owns this order?");
                const review = await ctx.approval("review", { show: { loaded, owner } });
                if (!review.approved) return "declined";
                return ctx.tool(post, { id: loaded.id });
            },
        });
        const store = memoryStore();
        const open = () => createRuntime({ workflows: [flow], store, scope });
        expect(() => open().run(flow, { id: -1 })).toThrow("valid");
        const r = open().run(flow, { id: 25 });
        const first = (await r.result).waits[0]!;
        const second = (await open().answer(first.id, "Maya")).result!.waits[0]!;
        expect(second.input).toMatchObject({ owner: "Maya", loaded: { id: 25 } });
        const third = (await open().approve(second.id)).result!.waits[0]!;
        expect(third.tool).toBe("post");
        expect(writes).toEqual([]);
        const final = await open().approve(third.id);
        expect(final.result).toMatchObject({ status: "done", output: { id: 25 } });
        expect(visited).toEqual([r.id + "-0"]);
        expect(writes).toEqual(["maya:25"]);
    });
    it("does not replay a completed step after a decline", async () => {
        const flow = workflow({
            name: "review",
            input,
            async run(ctx, { id }) {
                const ok = await ctx.approval("review", { show: id });
                return ok.approved ? "yes" : "no";
            },
        });
        const c = createRuntime({ scope, workflows: [flow] });
        const w = (await c.run("review", { id: 2 }).result).waits[0]!;
        await expect(c.approve(w.id, { edits: { id: 4 } })).rejects.toThrow("edited");
        expect((await c.decline(w.id)).result?.output).toBe("no");
    });
    it("fails closed when a resumed workflow requests a different step", async () => {
        let title = "load";
        const flow = workflow({
            name: "review",
            input,
            async run(ctx, { id }) {
                await ctx.step(title, async () => id);
                return ctx.approval("review", { show: id });
            },
        });
        const c = createRuntime({ scope, workflows: [flow] });
        const w = (await c.run(flow, { id: 2 }).result).waits[0]!;
        title = "replace";
        expect((await c.approve(w.id)).result?.status).toBe("failed");
    });
});

describe("model contract", () => {
    const read = tool({
        name: "read",
        description: "Read",
        input,
        effect: "read",
        async run({ id }) {
            return { id };
        },
    });
    const logger = () => ({ warn: vi.fn(), error: vi.fn() });
    // Like the Messages API: history with tool blocks needs the tools defined.
    const strict = (reply: (request: ModelRequest) => string | ReturnType<typeof toolCall>[]) =>
        scriptedModel(
            Array.from({ length: 30 }, () => (request: ModelRequest) => {
                const blocks = request.messages.flatMap((m) => m.content);
                if (blocks.some((b) => b.type === "tool_use") && !request.tools.length)
                    throw new Error("400 tool blocks without tools");
                return reply(request);
            }),
        );
    it("closes a run at the step limit with a summary call inside the limit", async () => {
        let n = 0;
        const model = strict((request) =>
            request.toolChoice === "none"
                ? "Read twice."
                : [toolCall("read", { id: 1 }, "r" + n++)],
        );
        const a = agent({ ...base, model, tools: [read], limits: { steps: 3 } });
        const result = await createRuntime({ agents: [a], scope }).run(a, "go").result;
        expect(result).toMatchObject({ status: "limit", code: "step_limit", text: "Read twice." });
        expect(model.requests.map((r) => r.toolChoice)).toEqual(["auto", "auto", "none"]);
        expect(model.requests[2]?.tools.map((t) => t.name)).toEqual(["read"]);
    });
    it("rejects names the model API can't use, naming the value", () => {
        const model = scriptedModel([]);
        const researcher = agent({ ...base, name: "Research Agent", model });
        expect(() =>
            createRuntime({ agents: [agent({ ...base, model, subagents: [researcher] })] }),
        ).toThrow("\"ask_Research Agent\" in agent \"assistant\"");
        expect(() =>
            createRuntime({
                agents: [agent({ ...base, model, tools: [{ ...read, name: "crm.lookup" }] })],
            }),
        ).toThrow("Invalid tool name \"crm.lookup\" in agent \"assistant\"");
        const long = agent({ ...base, name: "a".repeat(64), model });
        expect(() =>
            createRuntime({ agents: [agent({ ...base, model, subagents: [long] })] }),
        ).toThrow("Invalid subagent tool name \"ask_" + "a".repeat(64) + "\"");
        try {
            createRuntime({ agents: [agent({ ...base, name: "x y", model })] });
        } catch (error) {
            expect(error).toBeInstanceOf(AgentkitError);
            expect((error as AgentkitError).code).toBe("invalid_config");
        }
    });
    it("rejects a tool whose schema has no JSON Schema at startup", () => {
        const opaque = {
            ...read,
            input: {
                "~standard": { validate: (value: unknown) => ({ value: value as { id: number } }) },
            },
        };
        expect(() =>
            createRuntime({
                agents: [agent({ ...base, model: scriptedModel([]), tools: [opaque] })],
            }),
        ).toThrow("Tool \"read\" needs a schema with Standard JSON Schema support");
        const dated = tool({
            name: "when",
            description: "When",
            input: z.object({ at: z.date() }),
            async run() {
                return null;
            },
        });
        expect(() =>
            createRuntime({
                agents: [agent({ ...base, model: scriptedModel([]), tools: [dated] })],
            }),
        ).toThrow("Date cannot be represented");
    });
    it("sends the output schema as structured output, or in the prompt, and retries with issues", async () => {
        const output = z.object({ steps: z.array(z.string()) });
        const native = scriptedModel(["{\"steps\":[\"a\"]}"], undefined, {
            capabilities: { output: true },
        });
        const typed = agent({ ...base, model: native, output, effort: "high" });
        const done = await createRuntime({ agents: [typed], scope }).run(typed, "plan").result;
        expect(done.output?.steps).toEqual(["a"]);
        expectTypeOf(done.output).toEqualTypeOf<{ steps: string[] } | undefined>();
        expect(native.requests[0]).toMatchObject({
            system: base.instructions,
            effort: "high",
            output: { type: "object", required: ["steps"] },
        });
        const plain = scriptedModel([
            "```json\n{\"steps\":[1]}\n```",
            "```json\n{\"steps\":[\"b\"]}\n```",
        ]);
        const prompted = agent({ ...base, model: plain, output });
        const fixed = await createRuntime({ agents: [prompted], scope }).run(prompted, "plan")
            .result;
        expect(fixed).toMatchObject({ status: "done", output: { steps: ["b"] } });
        expect(plain.requests[0]?.output).toBeUndefined();
        expect(plain.requests[0]?.system).toContain("\"steps\"");
        expect(JSON.stringify(plain.requests[1]?.messages.at(-1))).toContain("steps.0: ");
        const text = await createRuntime({
            agents: [agent({ ...base, model: scriptedModel(["hi"]) })],
            scope,
        }).run(agent({ ...base, model: scriptedModel([]) }).name, "x").result;
        expect(text.output).toBe("hi");
    });
    it("tells the model which tool input was invalid", async () => {
        const model = scriptedModel([[toolCall("read", { id: "one" })], "ok"]);
        const a = agent({ ...base, model, tools: [read] });
        await createRuntime({ agents: [a], scope }).run(a, "go").result;
        expect(model.requests[1]?.messages.at(-1)?.content).toMatchObject([
            { is_error: true, content: expect.stringMatching(/^Invalid tool input: id: .*number/) },
        ]);
    });
    it("keeps the cause of failures with a code, logs the raw error and hides its message", async () => {
        const log = logger();
        const key = new Error("401 sk-live-123 rejected");
        const a = agent({ ...base, model: scriptedModel([key]) });
        const c = createRuntime({ agents: [a], scope, logger: log });
        const r = c.run(a, "go");
        expect(await r.result).toMatchObject({
            status: "failed",
            code: "model_error",
            error: "scripted failed (Error)",
        });
        expect(JSON.stringify(await c.runs.events(r.id))).not.toContain("sk-live");
        expect(log.warn).toHaveBeenCalledWith(
            expect.objectContaining({ err: key }),
            "Model call failed",
        );
        expect(log.error).toHaveBeenCalledWith(
            expect.objectContaining({ run: r.id }),
            "Run failed",
        );
        try {
            c.run("missing", "hi");
        } catch (error) {
            expect(error).toMatchObject({ code: "unknown_target" });
        }
        expect(() => c.run(a, " ")).toThrow(AgentkitError);
        const down = new TypeError("db down: ECONNREFUSED");
        const broken = tool({
            ...read,
            effect: "write",
            async run() {
                throw down;
            },
        });
        const b = agent({
            ...base,
            name: "b",
            model: scriptedModel([[toolCall("read", { id: 1 })], "ok"]),
            tools: [broken],
            guardrails: "allow",
        });
        await createRuntime({ agents: [b], scope, logger: log }).run(b, "go").result;
        expect(log.warn).toHaveBeenCalledWith(
            expect.objectContaining({ tool: "read", err: down }),
            "Tool failed",
        );
    });
    it("retries a retryable model error and tells consumers to drop the partial text", async () => {
        const busy = new ModelError("first", "first returned 529 overloaded_error", {
            status: 529,
            retryable: true,
        });
        const first = scriptedModel([{ content: "Half", fail: busy }, "Whole answer"], undefined, {
            id: "first",
        });
        const a = agent({ ...base, model: first });
        const r = createRuntime({ agents: [a], scope }).run(a, "go");
        const events: RunEvent[] = [];
        for await (const e of r) events.push(e);
        expect(events.map((e) => (e.type === "text" ? e.delta : e.type))).toEqual([
            "start",
            "Half",
            "error",
            "Whole answer",
            "step",
            "done",
        ]);
        expect(events[2]).toMatchObject({ code: "model_error", willRetry: true });
        expect((await r.result).text).toBe("Whole answer");
        const offline = scriptedModel([{ content: "Half", fail: new Error("reset") }], undefined, {
            id: "a",
        });
        const backup = scriptedModel(["Whole"], undefined, { id: "b" });
        const both = agent({ ...base, name: "both", model: [offline, backup] });
        const second = await createRuntime({ agents: [both], scope }).run(both, "go").result;
        expect(second).toMatchObject({ status: "done", text: "Whole" });
        expect(offline.requests).toHaveLength(1);
    });
    it("keeps the text of a refusal and of a cut-off reply", async () => {
        const refused = agent({
            ...base,
            model: scriptedModel([
                { content: "I can't", stop: "refusal", refusal: { category: "cyber" } },
            ]),
        });
        expect(
            await createRuntime({ agents: [refused], scope }).run(refused, "x").result,
        ).toMatchObject({
            status: "failed",
            code: "model_refused",
            text: "I can't",
            error: "The model declined to answer (cyber)",
        });
        const cut = agent({
            ...base,
            tools: [read],
            model: scriptedModel([
                {
                    content: [{ type: "text", text: "Part" }, toolCall("read", {})],
                    stop: "max_tokens",
                },
            ]),
        });
        expect(await createRuntime({ agents: [cut], scope }).run(cut, "x").result).toMatchObject({
            status: "limit",
            code: "max_tokens",
            text: "Part",
        });
    });
    it("gives each workflow agent call its own limits", async () => {
        const reads = (n: number) => [
            ...Array.from({ length: n }, (_, i) => [toolCall("read", { id: 1 }, "c" + i)]),
            "finished",
        ];
        const worker = agent({
            ...base,
            name: "worker",
            model: scriptedModel([...reads(13), ...reads(13), ...reads(20)]),
            tools: [read],
            limits: { steps: 15 },
        });
        const flow = workflow({
            name: "thrice",
            input,
            async run(ctx) {
                const first = await ctx.agent(worker, "one");
                const second = await ctx.agent(worker, "two");
                const third = await ctx.agent(worker, "three", { limits: { steps: 30 } });
                expectTypeOf(first).toEqualTypeOf<string>();
                return [first, second, third];
            },
        });
        const c = createRuntime({ agents: [worker], workflows: [flow], scope });
        const result = await c.run(flow, { id: 1 }).result;
        expect(result).toMatchObject({
            status: "done",
            output: ["finished", "finished", "finished"],
        });
        expectTypeOf(result.output).toEqualTypeOf<string[] | undefined>();
    });
    it("warns when a tool keeps running after its timeout", async () => {
        const log = logger();
        let finished = false;
        const slow = tool({
            name: "slow",
            description: "Slow",
            input,
            timeout: "10ms",
            async run() {
                await new Promise((resolve) => setTimeout(resolve, 40));
                finished = true;
                return null;
            },
        });
        const model = scriptedModel([[toolCall("slow", { id: 1 })], "ok"]);
        const a = agent({ ...base, model, tools: [slow], guardrails: "allow" });
        await createRuntime({ agents: [a], scope, logger: log }).run(a, "go").result;
        expect(model.requests[1]?.messages.at(-1)?.content).toMatchObject([
            { content: expect.stringContaining("It may still complete") },
        ]);
        await vi.waitFor(() => expect(finished).toBe(true));
        await vi.waitFor(() =>
            expect(log.warn).toHaveBeenCalledWith(
                expect.objectContaining({ tool: "slow" }),
                expect.stringContaining("after it was stopped"),
            ),
        );
    });
    it("rejects empty input and an empty handoff note", async () => {
        const a = agent({ ...base, model: scriptedModel([]) });
        const c = createRuntime({ agents: [a], scope });
        expect(() => c.run(a, "")).toThrow("isn't empty");
        const writer = agent({ ...base, name: "writer", model: scriptedModel([]) });
        const model = scriptedModel([[toolCall("handoff", { to: "writer", note: " " })], "kept"]);
        const front = agent({ ...base, name: "front", model, handoffs: [writer] });
        const r = await createRuntime({ agents: [front], scope }).run(front, "hi", { thread: "t" })
            .result;
        expect(r.text).toBe("kept");
        expect(model.requests[1]?.messages.at(-1)?.content).toMatchObject([
            { content: "Invalid delegation" },
        ]);
    });
});

describe("model calls", () => {
    const read = tool({
        name: "read",
        description: "Read",
        input,
        effect: "read",
        async run({ id }) {
            return { id };
        },
    });
    it("sends the same system prompt on every call, the closing one too", async () => {
        let n = 0;
        const model = scriptedModel(
            Array.from(
                { length: 3 },
                () => (request: ModelRequest) =>
                    request.toolChoice === "none"
                        ? "Read twice."
                        : [toolCall("read", { id: 1 }, "r" + n++)],
            ),
        );
        const a = agent({
            ...base,
            model,
            tools: [read],
            limits: { steps: 3 },
            output: z.object({ ok: z.boolean() }),
        });
        const c = createRuntime({
            agents: [a],
            scope,
            plugins: [plugin({ name: "time", prompt: { turn: () => "turn " + n } })],
        });
        expect((await c.run(a, "go", { thread: "t" }).result).status).toBe("limit");
        const systems = new Set(model.requests.map((r) => r.system));
        expect(systems.size).toBe(1);
        expect([...systems][0]).toContain("Help with orders.");
        // What changes per call is in the conversation, after the newest user turn.
        expect(model.requests[2]?.messages.at(-1)?.content).toContainEqual({
            type: "text",
            text: "turn 2\nYou can't call tools any more. Summarize the work completed so far and what is left.",
        });
    });
    it.each([
        [{ steps: 1 }, "step_limit"],
        [{ dollars: 0.1 }, "cost_limit"],
    ] as const)("counts a paid refusal before switching models with %j", async (limits, code) => {
        const first = scriptedModel([{ content: "", stop: "refusal" }], undefined, {
            id: "first",
            price: () => 0.15,
        });
        const second = scriptedModel(["extra"], undefined, { id: "second" });
        const a = agent({ ...base, model: [first, second], limits });
        const c = createRuntime({ agents: [a], scope });
        const run = c.run(a, "go");
        expect(await run.result).toMatchObject({ status: "limit", code, cost: 0.15 });
        expect(second.requests).toHaveLength(0);
        const events = await c.runs.events(run.id);
        expect(events.filter((e) => e.type === "step")).toMatchObject([
            { model: "first", stop: "refusal" },
        ]);
        expect(events.some((e) => e.type === "error" && e.willRetry)).toBe(false);
        await c.close();
    });
    it("tries the next model when one refuses, and pays for the refusal", async () => {
        const first = scriptedModel(
            [{ content: "", stop: "refusal" }],
            { input: 3, output: 1 },
            {
                id: "first",
            },
        );
        const second = scriptedModel(["Here it is."], { input: 2, output: 2 }, { id: "second" });
        const a = agent({ ...base, model: [first, second] });
        const c = createRuntime({ agents: [a], scope });
        const r = c.run(a, "go");
        expect(await r.result).toMatchObject({
            status: "done",
            text: "Here it is.",
            usage: { input: 5, output: 3 },
        });
        expect(second.requests[0]?.messages).toEqual(first.requests[0]?.messages);
        expect(
            (await c.runs.events(r.id)).filter((e) => e.type === "step").map((e) => e.model),
        ).toEqual(["first", "second"]);
        expect(await c.runs.events(r.id)).toContainEqual(
            expect.objectContaining({ type: "error", code: "model_refused", willRetry: true }),
        );
        const only = scriptedModel([{ content: "", stop: "refusal" }]);
        const alone = agent({ ...base, name: "alone", model: only });
        expect(
            await createRuntime({ agents: [alone], scope }).run(alone, "go").result,
        ).toMatchObject({ status: "failed", code: "model_refused" });
    });
    it("keeps a step of the parent's budget for its closing answer", async () => {
        const childModel = scriptedModel(
            Array.from(
                { length: 5 },
                (_, i) => (request: ModelRequest) =>
                    request.toolChoice === "none"
                        ? "Child summary."
                        : [toolCall("read", { id: 1 }, "c" + i)],
            ),
        );
        const child = agent({
            name: "helper",
            instructions: "Read.",
            model: childModel,
            tools: [read],
        });
        const parentModel = scriptedModel([
            [toolCall("ask_helper", { task: "Look it up." }, "p1")],
            (request) => (request.toolChoice === "none" ? "Parent summary." : "Done."),
        ]);
        const a = agent({ ...base, model: parentModel, subagents: [child], limits: { steps: 4 } });
        const result = await createRuntime({
            agents: [a],
            scope,
            store: memoryStore(),
            authorize: () => true,
        }).run(a, "go", {
            thread: "room",
            audience: "shared",
        }).result;
        // The child had 4 - 1 - 1 = 2 steps, so the parent still has the call that answers.
        expect(result).toMatchObject({ status: "limit", text: "Parent summary." });
        // A subagent stops at its limit; its parent writes the closing answer.
        expect(childModel.requests).toHaveLength(2);
        expect(parentModel.requests.map((r) => r.toolChoice)).toEqual(["auto", "none"]);
        // The child's task is the parent's words, not framed as a person's message.
        expect(childModel.requests[0]?.messages[0]?.content[0]).toEqual({
            type: "text",
            text: "Look it up.",
        });
        expect(childModel.requests[0]?.system).not.toContain("Several people");
        expect(parentModel.requests[0]?.messages[0]?.content[0]).toEqual({
            type: "text",
            text: JSON.stringify({ from: "maya", text: "go" }),
        });
    });
});

describe("hook bounds", () => {
    const read = tool({
        name: "read",
        description: "Read",
        input,
        effect: "read",
        async run({ id }) {
            return { id };
        },
    });
    it("stops a run whose hook is still working, and tells the hook", async () => {
        let seen: AbortSignal | undefined;
        const model = scriptedModel([[toolCall("read", { id: 1 })], "never"]);
        const a = agent({
            ...base,
            model,
            tools: [read],
            guardrails: {
                beforeTool: (_call, _scope, { signal }) => {
                    seen = signal;
                    return new Promise<never>(() => {});
                },
            },
        });
        const r = createRuntime({ agents: [a], scope }).run(a, "go");
        await vi.waitFor(() => expect(seen).toBeDefined());
        await r.stop();
        expect((await r.result).status).toBe("stopped");
        expect(seen?.aborted).toBe(true);
        expect(model.requests).toHaveLength(1);
    });
    it("asks for review when a hook runs past its minute", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            const model = scriptedModel([[toolCall("read", { id: 1 })]]);
            const a = agent({
                ...base,
                model,
                tools: [read],
                guardrails: { beforeTool: () => new Promise<never>(() => {}) },
            });
            const result = createRuntime({ agents: [a], scope }).run(a, "go").result;
            await vi.advanceTimersByTimeAsync(61_000);
            expect(await result).toMatchObject({ status: "waiting" });
        } finally {
            vi.useRealTimers();
        }
    });
    it("bounds canRun by the run's time limit", async () => {
        const model = scriptedModel(["hi"]);
        const a = agent({ ...base, model, limits: { time: "50ms" } });
        const c = createRuntime({ agents: [a], scope, canRun: () => new Promise<never>(() => {}) });
        expect((await c.run(a, "go").result).status).not.toBe("done");
        expect(model.requests).toHaveLength(0);
    });
});
