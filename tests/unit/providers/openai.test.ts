import { describe, expect, it } from "vitest";
import { openai } from "../../../sdk/src/providers/openai.ts";
import { xai } from "../../../sdk/src/providers/xai.ts";
import { catalog, costOf } from "../../../sdk/src/models/catalog.ts";
import { providerContract } from "../../../sdk/src/testing.ts";
import { fixtures, target } from "./test-support.ts";
import type { ModelChunk, ModelRequest } from "../../../sdk/src/core/engine.ts";

const serveOpenAI = fixtures("openai");
const serveXai = fixtures("xai");
const request: ModelRequest = {
    system: "Be brief.",
    messages: [{ role: "user", content: [{ type: "text", text: "Where is order 42?" }] }],
    tools: [{ name: "lookup", description: "Look up", input_schema: { type: "object" } }],
    toolChoice: "auto",
    cache: true,
    cacheKey: "k1",
};
async function collect(stream: AsyncIterable<ModelChunk>) {
    const chunks: ModelChunk[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    return chunks;
}
const done = (chunks: ModelChunk[]) => {
    const last = chunks.at(-1);
    if (last?.type !== "done") throw new Error("no done chunk");
    return last;
};
const signal = () => new AbortController().signal;

describe("openai contract", () => {
    for (const c of providerContract({
        make: target(serveOpenAI, (fetch) => openai("gpt-6.1-terra", { apiKey: "k", fetch })),
    }))
        it(c.name, c.run);
});
describe("xai contract", () => {
    for (const c of providerContract({
        make: target(serveXai, (fetch) => xai("grok-4.7", { apiKey: "k", fetch })),
    }))
        it(c.name, c.run);
});

describe("openai", () => {
    it("sends a stateless Responses request with effort, summaries, schema and cache key", async () => {
        const served = serveOpenAI("output");
        const model = openai("gpt-6.2-sol", {
            apiKey: "sk-test",
            fetch: served.fetch,
            thinking: "summarized",
            maxTokens: 2000,
            body: { safety_identifier: "u1" },
        });
        const output = {
            type: "object",
            properties: { answer: { type: "string" } },
            required: ["answer"],
        };
        await collect(model.stream({ ...request, tools: [], output, effort: "max" }, signal()));
        expect(served.urls[0]).toBe("https://api.openai.com/v1/responses");
        expect(served.headers[0]).toMatchObject({ authorization: "Bearer sk-test" });
        expect(JSON.parse(served.bodies[0]!)).toEqual({
            model: "gpt-6.2-sol",
            instructions: "Be brief.",
            input: [
                { role: "user", content: [{ type: "input_text", text: "Where is order 42?" }] },
            ],
            stream: true,
            store: false,
            include: ["reasoning.encrypted_content"],
            reasoning: { effort: "max", summary: "auto" },
            max_output_tokens: 2000,
            text: {
                format: {
                    type: "json_schema",
                    name: "output",
                    schema: { ...output, additionalProperties: false },
                    strict: true,
                },
            },
            prompt_cache_key: "k1",
            safety_identifier: "u1",
        });
    });
    it("leaves strict off for a schema with optional fields, and maps the closing call", async () => {
        const served = serveOpenAI("closing");
        await collect(
            openai("gpt-6-luna", { fetch: served.fetch, cache: false }).stream(
                {
                    ...request,
                    toolChoice: "none",
                    output: { type: "object", properties: { a: { type: "string" } } },
                },
                signal(),
            ),
        );
        const body = JSON.parse(served.bodies[0]!) as Record<string, unknown>;
        expect(body).toMatchObject({
            tool_choice: "none",
            tools: [{ type: "function", name: "lookup", strict: false }],
            text: { format: { strict: false, schema: { additionalProperties: false } } },
        });
        expect(body).not.toHaveProperty("prompt_cache_key");
    });
    it("normalizes usage and prices cache writes, reads and the long-context rate", async () => {
        const chunks = await collect(
            openai("gpt-6.1-terra", { fetch: serveOpenAI("text").fetch }).stream(request, signal()),
        );
        expect(chunks.filter((c) => c.type === "text").map((c) => c.delta)).toEqual([
            "Order 42 ",
            "shipped ",
            "on Monday.",
        ]);
        expect(done(chunks)).toMatchObject({
            stop: "end_turn",
            usage: { input: 70, output: 40, cacheRead: 20, cacheWrite: 30, reasoning: 12 },
            cost: (70 * 1 + 40 * 5 + 20 * 0.05 + 30 * 1.25) / 1e6,
        });
        const long = openai("gpt-6.1-terra", {
            fetch: async () =>
                new Response(
                    "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[],\"usage\":{\"input_tokens\":300000,\"output_tokens\":1000}}}\n\n",
                ),
        });
        expect(done(await collect(long.stream(request, signal()))).cost).toBeCloseTo(
            (300_000 * 2 + 1000 * 7.5) / 1e6,
        );
        // Writes kept 12 hours cost twice the 30-minute write rate.
        const usage =
            "\"usage\":{\"input_tokens\":100,\"output_tokens\":0,\"input_tokens_details\":{\"cache_write_tokens\":100," +
            "\"cache_write_tokens_details\":{\"ttl_30m_tokens\":40,\"ttl_12h_tokens\":60}}}";
        const twelve = openai("gpt-6.1-terra", {
            fetch: async () =>
                new Response(
                    `data: {"type":"response.completed","response":{"status":"completed","output":[],${usage}}}\n\n`,
                ),
        });
        expect(done(await collect(twelve.stream(request, signal()))).cost).toBeCloseTo(
            (40 * 1.25 + 60 * 2.5) / 1e6,
        );
    });
    it("carries the wait a rate limit asks for", async () => {
        const limited = openai("gpt-6.1-terra", {
            fetch: async () =>
                new Response("{\"error\":{\"type\":\"rate_limit\",\"message\":\"slow down\"}}", {
                    status: 429,
                    headers: { "retry-after": "7" },
                }),
        });
        await expect(collect(limited.stream(request, signal()))).rejects.toMatchObject({
            retryable: true,
            retryAfter: 7000,
        });
    });
    it("keeps reasoning items and call ids so they go back in order", async () => {
        const served = serveOpenAI("replay");
        const model = openai("gpt-6.1-terra", { fetch: served.fetch });
        const first = done(await collect(model.stream(request, signal())));
        expect(first.content).toEqual([
            {
                type: "thinking",
                thinking: "Checking the order.",
                signature: JSON.stringify({ id: "rs_1", encrypted_content: "OWN-SIGNATURE-enc-1" }),
                origin: "openai:gpt-6.1-terra",
            },
            {
                type: "tool_use",
                id: "call_a1",
                name: "lookup",
                input: { id: "42" },
                signature: "fc_1",
                origin: "openai:gpt-6.1-terra",
            },
        ]);
        await collect(
            model.stream(
                {
                    ...request,
                    messages: [
                        ...request.messages,
                        { role: "assistant", content: first.content },
                        {
                            role: "user",
                            content: [
                                {
                                    type: "tool_result",
                                    tool_use_id: "call_a1",
                                    content: "shipped",
                                    is_error: false,
                                },
                                { type: "text", text: "Thanks" },
                            ],
                        },
                    ],
                },
                signal(),
            ),
        );
        expect((JSON.parse(served.bodies[1]!) as { input: unknown[] }).input).toEqual([
            { role: "user", content: [{ type: "input_text", text: "Where is order 42?" }] },
            {
                type: "reasoning",
                id: "rs_1",
                summary: [{ type: "summary_text", text: "Checking the order." }],
                encrypted_content: "OWN-SIGNATURE-enc-1",
            },
            {
                type: "function_call",
                id: "fc_1",
                call_id: "call_a1",
                name: "lookup",
                arguments: "{\"id\":\"42\"}",
            },
            { type: "function_call_output", call_id: "call_a1", output: "shipped" },
            { role: "user", content: [{ type: "input_text", text: "Thanks" }] },
        ]);
    });
    it("maps refusals, the output cap and errors", async () => {
        const run = (scenario: string) =>
            collect(
                openai("gpt-6.1-terra", { fetch: serveOpenAI(scenario).fetch }).stream(
                    request,
                    signal(),
                ),
            );
        expect(done(await run("refusal"))).toMatchObject({
            stop: "refusal",
            refusal: { explanation: "I can't help with that." },
        });
        expect(done(await run("max_tokens"))).toMatchObject({ stop: "max_tokens" });
        await expect(run("quota")).rejects.toMatchObject({ status: 429, retryable: false });
        await expect(run("failed")).rejects.toMatchObject({
            retryable: true,
            message: "openai:gpt-6.1-terra failed with server_error: The model failed.",
        });
        await expect(run("context_window")).rejects.toMatchObject({
            code: "context_window",
            retryable: false,
            message: expect.stringContaining("returned 400 context_length_exceeded"),
        });
        await expect(run("fatal")).rejects.not.toMatchObject({
            message: expect.stringContaining("sk-"),
        });
    });
    it("rounds effort to what the model takes and requires rates for unknown models", async () => {
        const served = serveXai("text");
        await collect(
            xai("grok-4.3", { fetch: served.fetch }).stream(
                { ...request, effort: "max" },
                signal(),
            ),
        );
        // Grok 4.3 takes low and medium, so "max" rounds down to medium.
        expect(JSON.parse(served.bodies[0]!)).toMatchObject({ reasoning: { effort: "medium" } });
        expect(served.urls[0]).toBe("https://api.grok.com/v1/responses");
        expect(() => openai("gpt-unknown")).toThrow("isn't in the model catalog");
        expect(
            openai("my-deployment", { rates: { input: 1, output: 2 } }).capabilities,
        ).toMatchObject({
            tools: true,
            output: true,
        });
    });
    it("uses the cost xAI reports", async () => {
        const chunks = await collect(
            xai("grok-4.7", { fetch: serveXai("text").fetch }).stream(request, signal()),
        );
        // 4,200,000 ticks of 1e-10 dollars, not the catalog's price for the tokens.
        expect(done(chunks).cost).toBeCloseTo(0.00042, 8);
        expect(costOf(done(chunks).usage, catalog.get("xai:grok-4.7")!.rates)).not.toBeCloseTo(
            0.00042,
            8,
        );
    });
});
