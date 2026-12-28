import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { postgres } from "@agentkit/sdk/postgres";
import { readFileSync } from "node:fs";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { agent, createRuntime, memoryStore, tool, type ModelProvider } from "@agentkit/sdk";
import { anthropic } from "@agentkit/sdk/anthropic";
import { google } from "@agentkit/sdk/google";
import { openai } from "@agentkit/sdk/openai";
import { xai } from "@agentkit/sdk/xai";
import { openrouter } from "@agentkit/sdk/openrouter";
import { openaiCompatible } from "@agentkit/sdk/compatible";
import { ollama } from "@agentkit/sdk/ollama";
import { modelServer, type Exchange, type Protocol } from "../support/model-server.ts";

const scope = { workspace: "acme", user: "maya" };
const adapters = {
    anthropic: "anthropic",
    openai: "responses",
    xai: "responses",
    google: "gemini",
    compatible: "chat",
    openrouter: "chat",
    ollama: "chat",
} as const;
type Provider = keyof typeof adapters;
const modelName = "warehouse-1";

async function endpoint(name: Provider, steps: Exchange[]) {
    const server = await modelServer(adapters[name], modelName, steps, name === "ollama");
    onTestFinished(server.close);
    const options = {
        baseURL: server.baseURL,
        apiKey: server.apiKey,
        rates: { input: 1, output: 2 },
    };
    const factory = {
        anthropic: () => anthropic(modelName, { ...options, maxRetries: 0 }),
        openai: () => openai(modelName, options),
        xai: () => xai(modelName, options),
        google: () => google(modelName, options),
        compatible: () => openaiCompatible(modelName, { ...options, name: "local" }),
        openrouter: () => openrouter(modelName, options),
        ollama: () => ollama(modelName, { baseURL: server.baseURL }),
    };
    return { ...server, model: factory[name]() };
}

const query = "Where is box 42?";
const call = { id: "call_42", name: "locate", input: { box: 42 } };
const instructions = "Use the inventory tool";
const ask = { prompt: query, system: instructions, tools: ["locate"], reply: call };
const answer = "Montréal • shelf 7";
const privateNote = "Invoice \\north\\42\nOwner \"Maya\"";
const found = {
    result: { id: call.id, content: { location: answer } },
    forbid: ["staffOnly", privateNote],
    reply: answer,
};

async function inventory(name: Provider, steps: Exchange[]) {
    const api = await endpoint(name, steps);
    const reads: number[] = [];
    const locate = tool({
        name: "locate",
        description: "Locate a box",
        effect: "read",
        input: z.object({ box: z.number().int() }),
        async run({ box }) {
            reads.push(box);
            return { location: box === 42 ? answer : "unknown", staffOnly: "back entrance" };
        },
        toModel: (row) => ({ location: row.location }),
    });
    const assistant = agent({ name: "inventory", instructions, model: api.model, tools: [locate] });
    const client = createRuntime({ scope, agents: [assistant] });
    onTestFinished(() => client.close());
    return { api, reads, client, run: client.run(assistant, query) };
}

for (const name of Object.keys(adapters) as Provider[]) {
    it(name + " streams a tool call and returns the projected result with usage", async () => {
        const { run, reads } = await inventory(name, [ask, found]);
        const text = [];
        for await (const event of run) if (event.type === "text") text.push(event.delta);
        const result = await run.result;
        expect(result).toMatchObject({
            status: "done",
            text: answer,
            usage: { input: 16, output: 10 },
        });
        expect(result.cost).toBeCloseTo(name === "ollama" ? 0 : 0.000036, 9);
        expect(text.join("")).toBe(answer);
        expect(reads).toEqual([42]);
    });

    it(name + " posts a corrected shipment once after review and restart", async () => {
        const body = "Box 42 ships on Tuesday";
        const api = await endpoint(name, [
            {
                prompt: "Notify the buyer",
                reply: {
                    id: "notify_42",
                    name: "notify",
                    input: { body: "Box 42 ships on Monday" },
                },
            },
            {
                result: { id: "notify_42", content: { sent: body } },
                forbid: ["internal-receipt"],
                reply: "Buyer notified.",
            },
        ]);
        const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
        const schema = "sdk_" + randomUUID().replaceAll("-", "");
        const store = postgres({ pool, schema });
        const assistant = agent({
            name: "dispatch",
            instructions: "Notify the buyer",
            model: api.model,
            guardrails: { tools: { notify: { approvers: "shipping" } } },
            tools: [
                tool({
                    name: "notify",
                    description: "Send shipment update",
                    effect: "send",
                    input: z.object({ body: z.string().trim() }),
                    async run({ body }, ctx) {
                        await pool.query(`INSERT INTO ${schema}.notifications VALUES ($1,$2)`, [
                            ctx.user,
                            body,
                        ]);
                        return { sent: body, receipt: "internal-receipt" };
                    },
                    toModel: ({ sent }) => ({ sent }),
                }),
            ],
        });
        const open = () =>
            createRuntime({ agents: [assistant], store, approvers: async () => ["lee"] });
        const first = open();
        const reviewer = { ...scope, user: "lee" };
        try {
            await store.migrate();
            await pool.query(`CREATE TABLE ${schema}.notifications(actor text,body text)`);
            const run = first.for(scope).run(assistant, "Notify the buyer");
            const [draft] = (await run.result).waits;
            await first.for(reviewer).approve(draft!.id, { edits: { body: " " + body + " " } });
            const [corrected] = await first.for(reviewer).waits.list();
            expect(corrected?.input).toEqual({ body });
            expect(corrected?.id).not.toBe(draft!.id);
            expect((await pool.query(`SELECT * FROM ${schema}.notifications`)).rows).toEqual([]);
            await first.close();
            const next = open();
            try {
                const review = next.for(reviewer);
                expect((await review.approve(draft!.id)).status).toBe("already");
                const decisions = await Promise.all([
                    review.approve(corrected!.id),
                    review.approve(corrected!.id),
                ]);
                expect(decisions.map((d) => d.status).sort()).toEqual(["already", "approved"]);
                expect((await next.for(scope).runs.get(run.id))?.result?.text).toBe(
                    "Buyer notified.",
                );
                expect((await pool.query(`SELECT * FROM ${schema}.notifications`)).rows).toEqual([
                    { actor: scope.user, body },
                ]);
            } finally {
                await next.close();
            }
        } finally {
            await first.close();
            await store.close();
            await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
            await pool.end();
        }
    });
    it(
        name + " retries an overloaded model and never repeats a tool on interrupted completion",
        async () => {
            const { client, run, reads } = await inventory(name, [
                { ...ask, reply: { status: 429 } },
                ask,
                { ...found, interrupt: "truncate" },
                found,
            ]);
            expect(await run.result).toMatchObject({ status: "done", text: answer });
            expect(reads).toEqual([42]);
            const errors = (await client.runs.events(run.id)).filter(
                (e) => e.type === "error" && e.willRetry,
            );
            expect(errors).toHaveLength(2);
        },
    );
    it(name + " stops a rejected request without running tools or retrying", async () => {
        const { run, reads } = await inventory(name, [{ ...ask, reply: { status: 401 } }]);
        expect(await run.result).toMatchObject({ status: "failed", code: "model_error" });
        expect(reads).toEqual([]);
    });
    it(
        name + " cancels at the socket before any tool executes",
        async () => {
            const { run, api, reads } = await inventory(name, [
                { ...ask, reply: "Looking up the parcel", interrupt: "pause" },
            ]);
            await Promise.race([
                api.paused,
                run.result.then(() => {
                    throw new Error("Run ended before pause");
                }),
            ]);
            await run.stop();
            expect((await run.result).status).toBe("stopped");
            await api.disconnected;
            expect(reads).toEqual([]);
        },
        10000,
    );
    it(name + " requests structured output and repairs an invalid extraction", async () => {
        const api = await endpoint(name, [
            {
                prompt: "Extract box 42",
                check(body) {
                    const field: Record<Protocol, string> = {
                        anthropic: "output_config",
                        chat: "response_format",
                        responses: "text",
                        gemini: "generationConfig",
                    };
                    expect(JSON.stringify(body[field[adapters[name]]])).toContain("box");
                },
                reply: "{\"box\":\"bad\"}",
            },
            {
                check(body) {
                    expect(JSON.stringify(body)).toContain("bad");
                },
                reply: "{\"box\":42}",
            },
        ]);
        const parser = agent({
            name: "parse",
            instructions: "Extract the box",
            model: api.model,
            output: z.object({ box: z.number() }),
        });
        const client = createRuntime({ agents: [parser], scope });
        onTestFinished(() => client.close());
        expect(await client.run(parser, "Extract box 42").result).toMatchObject({
            status: "done",
            output: { box: 42 },
        });
    });
}

it("switches providers on a permanent failure without losing the tool result", async () => {
    const first = await endpoint("openai", [ask, { ...found, reply: { status: 403 } }]);
    const second = await endpoint("compatible", [found]);
    let reads = 0;
    const locate = tool({
        name: "locate",
        description: "Locate",
        effect: "read",
        input: z.object({ box: z.number() }),
        async run() {
            reads++;
            return { location: answer };
        },
    });
    const assistant = agent({
        name: "research",
        instructions,
        tools: [locate],
        model: [first.model, second.model],
    });
    const client = createRuntime({ scope, agents: [assistant] });
    onTestFinished(() => client.close());
    expect(await client.run(assistant, query).result).toMatchObject({
        text: answer,
        status: "done",
    });
    expect(reads).toBe(1);
});

for (const [problem, reason] of [
    ["wrong ID", "Wrong tool result ID"],
    ["empty status", "Tool result"],
    ["leaked note", "Private field"],
    ["escaped note", "Private field"],
    ["unknown tool", "Undeclared tool"],
    ["extra request", "Unexpected extra model call"],
] as const) {
    it("detects a broken application even if it ignores HTTP errors: " + problem, async () => {
        const request = {
            model: modelName,
            stream: true,
            messages: [
                { role: "assistant", content: [{ type: "tool_use", ...call }] },
                {
                    role: "user",
                    content: [
                        {
                            type: "tool_result",
                            tool_use_id: problem === "wrong ID" ? "stale" : call.id,
                            content: JSON.stringify(
                                problem === "empty status"
                                    ? {}
                                    : {
                                          location: answer,
                                          ...(problem === "escaped note"
                                              ? { memo: privateNote }
                                              : {}),
                                          ...(problem === "leaked note"
                                              ? { staffOnly: "gate" }
                                              : {}),
                                      },
                            ),
                        },
                    ],
                },
            ],
        };
        const api = await modelServer(
            "anthropic",
            modelName,
            problem === "extra request"
                ? []
                : [problem === "unknown tool" ? { reply: call } : found],
        );
        try {
            const response = await fetch(api.origin + api.path, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: "Bearer " + api.apiKey,
                    "anthropic-version": "2026-10-21",
                },
                body: JSON.stringify(request),
            });
            expect(response.status).toBe(400);
            await response.text();
        } finally {
            await expect(api.close()).rejects.toThrow(reason);
        }
    });
}

for (const name of ["openai", "xai", "google", "ollama", "openrouter"] as const) {
    const fixture = (file: string) =>
        readFileSync(new URL("../fixtures/" + name + "/" + file, import.meta.url), "utf8");
    for (const [file, status, code] of [
        ["refusal.sse", "failed", "model_refused"],
        ["max_tokens.sse", "limit", "max_tokens"],
        ["context_window.json", "limit", "context_window"],
    ] as const) {
        it(name + " propagates " + code + " without executing inventory tools", async () => {
            const raw = fixture(file);
            const reply = file.endsWith(".json")
                ? (JSON.parse(raw) as { status: number; body: Record<string, unknown> })
                : { sse: raw };
            const { run, reads } = await inventory(name, [{ ...ask, reply }]);
            expect(await run.result).toMatchObject({ status, code });
            expect(reads).toEqual([]);
        });
    }

    it(
        name + " preserves both IDs and corresponding results for two tool calls in one answer",
        async () => {
            const api = await endpoint(name, [
                {
                    prompt: "Compare 42 and 43",
                    tools: ["lookup"],
                    reply: { sse: fixture("tool_calls.sse") },
                },
                {
                    check(body) {
                        const ids = name === "google" ? ["fc-1", "fc-2"] : ["call_a1", "call_b2"];
                        const outputs = ["42", "43"].map((id) =>
                            JSON.stringify({ label: "bin-" + id }),
                        );
                        if (name === "google") {
                            expect(body.contents).toEqual(
                                expect.arrayContaining([
                                    expect.objectContaining({
                                        role: "user",
                                        parts: ids.map((id, i) => ({
                                            functionResponse: {
                                                name: "lookup",
                                                id,
                                                response: { result: outputs[i] },
                                            },
                                        })),
                                    }),
                                ]),
                            );
                        } else if (name === "openai" || name === "xai") {
                            expect(body.input).toEqual(
                                expect.arrayContaining(
                                    ids.map((id, i) => ({
                                        type: "function_call_output",
                                        call_id: id,
                                        output: outputs[i],
                                    })),
                                ),
                            );
                        } else {
                            expect(body.messages).toEqual(
                                expect.arrayContaining(
                                    ids.map((id, i) => ({
                                        role: "tool",
                                        tool_call_id: id,
                                        content: outputs[i],
                                    })),
                                ),
                            );
                        }
                    },
                    reply: "Different bins.",
                },
            ]);
            const lookups: string[] = [];
            const lookup = tool({
                name: "lookup",
                description: "Find bin",
                effect: "read",
                input: z.object({ id: z.string() }),
                async run({ id }) {
                    lookups.push(id);
                    return { label: "bin-" + id };
                },
            });
            const assistant = agent({
                name: "compare",
                instructions: "Compare both bins",
                model: api.model,
                tools: [lookup],
            });
            const client = createRuntime({ scope, agents: [assistant] });
            onTestFinished(() => client.close());
            expect((await client.run(assistant, "Compare 42 and 43").result).text).toBe(
                "Different bins.",
            );
            expect(lookups).toEqual(["42", "43"]);
        },
    );
}

it("recovers from a dropped socket before the tool arguments finish", async () => {
    const { run, reads } = await inventory("openai", [
        { ...ask, interrupt: "disconnect" },
        ask,
        found,
    ]);
    expect(await run.result).toMatchObject({ status: "done", text: answer });
    expect(reads).toEqual([42]);
});

it("rejects an invalid model argument before the lookup and allows a correction", async () => {
    const { run, reads } = await inventory("anthropic", [
        { ...ask, reply: { ...call, id: "bad", input: { box: "42" } } },
        { result: { id: "bad", error: true }, reply: call },
        found,
    ]);
    expect(await run.result).toMatchObject({ status: "done", text: answer });
    expect(reads).toEqual([42]);
});

it("does not silently pass an incomplete conversation", async () => {
    const api = await modelServer("responses", modelName, [ask]);
    await expect(api.close()).rejects.toThrow("unused exchanges");
});

it.each([true, false])(
    "resumes a reviewed shipment after redeploy (active model retained: %s)",
    async (retained) => {
        const first = await endpoint("openai", [{ prompt: "Ship box 42", reply: { status: 403 } }]);
        const fallback = await endpoint("compatible", [
            { prompt: "Ship box 42", reply: { id: "ship_42", name: "ship", input: { box: 42 } } },
            ...(retained ? [{ result: { id: "ship_42", content: "sent" }, reply: "Shipped" }] : []),
        ]);
        const shipments: number[] = [];
        const ship = tool({
            name: "ship",
            description: "Ship a box",
            effect: "send",
            input: z.object({ box: z.number() }),
            async run({ box }) {
                shipments.push(box);
                return "sent";
            },
        });
        const store = memoryStore();
        const open = (model: ModelProvider | [ModelProvider, ModelProvider]) => {
            const worker = agent({
                name: "warehouse",
                model,
                instructions: "Handle shipments",
                tools: [ship],
            });
            const runtime = createRuntime({ agents: [worker], scope, store });
            onTestFinished(() => runtime.close());
            return runtime;
        };
        const initial = open([first.model, fallback.model]);
        const [wait] = (await initial.run("warehouse", "Ship box 42").result).waits;
        expect(wait?.tool).toBe("ship");
        await initial.close();
        const next = open(retained ? fallback.model : first.model);
        const { result } = await next.approve(wait!.id);
        expect(shipments).toEqual(retained ? [42] : []);
        expect((await next.runs.get(wait!.run))?.result).toEqual(result);
        expect(result).toMatchObject(
            retained
                ? { status: "done", text: "Shipped" }
                : { status: "failed", code: "replay_mismatch" },
        );
    },
);
