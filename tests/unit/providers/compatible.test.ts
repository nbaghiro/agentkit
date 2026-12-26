import { afterEach, describe, expect, it, vi } from "vitest";
import { messagesOf, openaiCompatible } from "../../../sdk/src/providers/compatible.ts";
import { openrouter } from "../../../sdk/src/providers/openrouter.ts";
import { ollama } from "../../../sdk/src/providers/ollama.ts";
import { providerContract } from "../../../sdk/src/testing.ts";
import { fixtures, target } from "./test-support.ts";
import type { ModelChunk, ModelRequest } from "../../../sdk/src/core/engine.ts";

const serveRouter = fixtures("openrouter");
const serveOllama = fixtures("ollama");
const request: ModelRequest = {
    system: "Be brief.",
    messages: [{ role: "user", content: [{ type: "text", text: "Where is order 42?" }] }],
    tools: [{ name: "lookup", description: "Look up", input_schema: { type: "object" } }],
    toolChoice: "auto",
    cache: true,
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
afterEach(() => vi.unstubAllEnvs());

describe("openrouter contract", () => {
    for (const c of providerContract({
        make: target(serveRouter, (fetch) =>
            openrouter("anthropic/claude-sonnet-5-6", { apiKey: "k", fetch }),
        ),
    }))
        it(c.name, c.run);
});
describe("ollama contract", () => {
    // Ollama's reasoning isn't sent back, so the replay case doesn't apply.
    for (const c of providerContract({
        make: target(serveOllama, (fetch) => ollama("llama3.3:70b", { fetch })),
        skip: ["replay"],
    }))
        it(c.name, c.run);
});
describe("openaiCompatible contract", () => {
    for (const c of providerContract({
        make: target(serveOllama, (fetch) =>
            openaiCompatible("local-model", {
                name: "local",
                baseURL: "http://127.0.0.1:1/v1",
                rates: { input: 0, output: 0 },
                quirks: { reasoning: "reasoning", replayReasoning: "always" },
                fetch,
            }),
        ),
    }))
        it(c.name, c.run);
});

describe("openrouter", () => {
    it("sends reasoning effort, cache marks for Anthropic models and the billed cost", async () => {
        const served = serveRouter("replay");
        const model = openrouter("anthropic/claude-sonnet-5-6", {
            apiKey: "or-key",
            fetch: served.fetch,
            body: { provider: { sort: "price" } },
        });
        expect(model.id).toBe("openrouter:anthropic/claude-sonnet-5-6");
        const first = done(await collect(model.stream({ ...request, effort: "low" }, signal())));
        expect(served.urls[0]).toBe("https://openrouter.ai/api/v1/chat/completions");
        expect(served.headers[0]).toMatchObject({ authorization: "Bearer or-key" });
        expect(JSON.parse(served.bodies[0]!)).toEqual({
            model: "anthropic/claude-sonnet-5-6",
            messages: [
                { role: "system", content: "Be brief." },
                { role: "user", content: "Where is order 42?" },
            ],
            tools: [
                {
                    type: "function",
                    function: {
                        name: "lookup",
                        description: "Look up",
                        parameters: { type: "object" },
                    },
                },
            ],
            tool_choice: "auto",
            stream: true,
            reasoning: { effort: "low" },
            cache_control: { type: "ephemeral" },
            provider: { sort: "price" },
        });
        expect(first).toMatchObject({
            stop: "tool_use",
            cost: 0.00042,
            usage: { input: 70, output: 40, cacheRead: 20, cacheWrite: 30, reasoning: 12 },
            content: [
                { type: "thinking", thinking: "Checking the order.", origin: model.id },
                { type: "tool_use", id: "call_a1", name: "lookup", input: { id: "42" } },
            ],
        });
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
                                    content: "ok",
                                    is_error: false,
                                },
                            ],
                        },
                    ],
                },
                signal(),
            ),
        );
        const sent = (JSON.parse(served.bodies[1]!) as { messages: unknown[] }).messages;
        expect(sent.slice(2)).toEqual([
            {
                role: "assistant",
                content: null,
                reasoning_details: [
                    {
                        type: "reasoning.text",
                        text: "Checking the order.",
                        signature: "OWN-SIGNATURE-1",
                        id: "r1",
                        index: 0,
                    },
                ],
                tool_calls: [
                    {
                        id: "call_a1",
                        type: "function",
                        function: { name: "lookup", arguments: "{\"id\":\"42\"}" },
                    },
                ],
            },
            { role: "tool", tool_call_id: "call_a1", content: "ok" },
        ]);
    });
    it("adds the upstream provider's charge for your own key", async () => {
        const model = openrouter("openai/gpt-6.1-terra", {
            apiKey: "k",
            fetch: async () =>
                new Response(
                    "data: {\"choices\":[{\"delta\":{\"content\":\"Hi\"},\"finish_reason\":\"stop\"}]}\n\n" +
                        "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":2,\"cost\":0.0001,\"cost_details\":{\"upstream_inference_cost\":0.002}}}\n\n" +
                        "data: [DONE]\n\n",
                ),
        });
        expect(done(await collect(model.stream(request, signal()))).cost).toBeCloseTo(0.0021, 8);
    });
    it("reports an error sent mid-stream as retryable", async () => {
        await expect(
            collect(
                openrouter("openai/gpt-6.1-terra", {
                    fetch: serveRouter("midstream").fetch,
                }).stream(request, signal()),
            ),
        ).rejects.toMatchObject({
            retryable: true,
            message: expect.stringContaining("Provider returned error"),
        });
    });
});

describe("ollama", () => {
    it("reads OLLAMA_HOST, leaves tool_choice out of the closing call and costs nothing", async () => {
        vi.stubEnv("OLLAMA_HOST", "10.0.0.5:11434");
        const served = serveOllama("closing");
        const chunks = await collect(
            ollama("llama3.3:70b", { fetch: served.fetch }).stream(
                { ...request, toolChoice: "none" },
                signal(),
            ),
        );
        expect(served.urls[0]).toBe("http://10.0.0.5:11434/v1/chat/completions");
        const body = JSON.parse(served.bodies[0]!) as Record<string, unknown>;
        expect(body).not.toHaveProperty("tool_choice");
        expect(body).toMatchObject({ stream_options: { include_usage: true } });
        expect(done(chunks)).toMatchObject({ stop: "end_turn", cost: 0 });
        expect(ollama("x").id).toBe("ollama:x");
    });
});

describe("openaiCompatible", () => {
    const local = (body: string, quirks = {}) =>
        openaiCompatible("m", {
            name: "local",
            baseURL: "http://127.0.0.1:1/v1",
            rates: { input: 0, output: 0 },
            quirks,
            fetch: async () => new Response(body),
        });
    it("fails a stream with no finish reason unless the server is known to leave it out", async () => {
        const cut = "data: {\"choices\":[{\"delta\":{\"content\":\"The answer is\"}}]}\n\n";
        await expect(collect(local(cut).stream(request, signal()))).rejects.toMatchObject({
            retryable: true,
        });
        const lenient = local(cut, { lenientFinish: true });
        expect(done(await collect(lenient.stream(request, signal())))).toMatchObject({
            stop: "end_turn",
        });
    });
    it("leaves out an assistant turn with nothing to send, and ids calls per response", async () => {
        const sent = messagesOf(
            "",
            [
                { role: "user", content: [{ type: "text", text: "hi" }] },
                {
                    role: "assistant",
                    content: [{ type: "thinking", thinking: "hm", signature: "", origin: "x" }],
                },
                { role: "user", content: [{ type: "text", text: "again" }] },
            ],
            "local:m",
            {},
        );
        expect(sent.map((m) => m.role)).toEqual(["user", "user"]);
        const call =
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"name\":\"lookup\",\"arguments\":\"{}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n";
        const idOf = async () => {
            const [b] = done(await collect(local(call).stream(request, signal()))).content;
            return b?.type === "tool_use" ? b.id : "";
        };
        expect(await idOf()).not.toBe(await idOf());
    });
    it("needs a name, a base URL and rates for a model the catalog doesn't list", () => {
        expect(() => openaiCompatible("m", { name: "Bad Name", baseURL: "http://x" })).toThrow(
            "Invalid provider name",
        );
        expect(() => openaiCompatible("m", { name: "local", baseURL: "http://x" })).toThrow(
            "local:m isn't in the model catalog",
        );
    });
    it("sends json_object with the schema in the prompt, and matches context errors by text", async () => {
        const served = serveOllama("output");
        const model = openaiCompatible("m", {
            name: "local",
            baseURL: "http://x/v1",
            rates: { input: 1, output: 1 },
            quirks: { structured: "json_object", contextErrors: ["maximum context length"] },
            fetch: served.fetch,
        });
        expect(model.capabilities?.output).toBe(false);
        await collect(
            model.stream(
                {
                    ...request,
                    output: { type: "object", properties: { answer: { type: "string" } } },
                },
                signal(),
            ),
        );
        const body = JSON.parse(served.bodies[0]!) as { messages: { content: string }[] };
        expect(body).toMatchObject({ response_format: { type: "json_object" } });
        expect(body.messages[0]!.content).toContain("\"answer\"");
        await expect(
            collect(
                openaiCompatible("m", {
                    name: "local",
                    baseURL: "http://x/v1",
                    rates: { input: 1, output: 1 },
                    fetch: serveOllama("context_window").fetch,
                }).stream(request, signal()),
            ),
        ).rejects.toMatchObject({ code: "context_window", retryable: false });
    });
});
