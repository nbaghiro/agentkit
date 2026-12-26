import { describe, expect, it } from "vitest";
import { google } from "../../../sdk/src/providers/google.ts";
import { providerContract } from "../../../sdk/src/testing.ts";
import { fixtures, target } from "./test-support.ts";
import type { ModelChunk, ModelRequest } from "../../../sdk/src/core/engine.ts";

const serve = fixtures("google");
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
const run = (scenario: string, model = "gemini-4-neon") =>
    collect(google(model, { apiKey: "g", fetch: serve(scenario).fetch }).stream(request, signal()));

describe("google contract", () => {
    for (const c of providerContract({
        make: target(serve, (fetch) => google("gemini-4-neon", { apiKey: "g", fetch })),
    }))
        it(c.name, c.run);
});

describe("google", () => {
    it("sends generateContent with thinking level, tools and the key in a header", async () => {
        const served = serve("text");
        await collect(
            google("gemini-4-carbon", {
                apiKey: "g-key",
                fetch: served.fetch,
                thinking: "summarized",
                maxTokens: 1000,
                body: { generationConfig: { seed: 7 } },
            }).stream({ ...request, effort: "max", toolChoice: "none" }, signal()),
        );
        expect(served.urls[0]).toBe(
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse",
        );
        expect(served.headers[0]).toMatchObject({ "x-goog-api-key": "g-key" });
        expect(JSON.parse(served.bodies[0]!)).toEqual({
            systemInstruction: { parts: [{ text: "Be brief." }] },
            contents: [{ role: "user", parts: [{ text: "Where is order 42?" }] }],
            tools: [
                {
                    functionDeclarations: [
                        {
                            name: "lookup",
                            description: "Look up",
                            parametersJsonSchema: { type: "object" },
                        },
                    ],
                },
            ],
            toolConfig: { functionCallingConfig: { mode: "NONE" } },
            generationConfig: {
                maxOutputTokens: 1000,
                thinkingConfig: { thinkingLevel: "high", includeThoughts: true },
                seed: 7,
            },
        });
    });
    it("enforces a schema only on calls without tools", async () => {
        const output = { type: "object", properties: { answer: { type: "string" } } };
        const served = serve("output");
        const model = google("gemini-4-neon", { fetch: served.fetch });
        await collect(model.stream({ ...request, tools: [], output }, signal()));
        expect(JSON.parse(served.bodies[0]!)).toMatchObject({
            generationConfig: {
                responseFormat: { text: { mimeType: "APPLICATION_JSON", schema: output } },
            },
        });
        const withTools = serve("output");
        await collect(
            google("gemini-4-neon", { fetch: withTools.fetch }).stream(
                { ...request, output },
                signal(),
            ),
        );
        const body = JSON.parse(withTools.bodies[0]!) as {
            systemInstruction: { parts: { text: string }[] };
        };
        expect(body.systemInstruction.parts[0]!.text).toContain("\"answer\"");
    });
    it("normalizes usage, counts thinking as output and keeps a text part's signature", async () => {
        const last = done(await run("text"));
        expect(last).toMatchObject({
            stop: "end_turn",
            content: [
                { type: "text", text: "Order 42 shipped on Monday." },
                {
                    type: "thinking",
                    thinking: "",
                    signature: "text-sig",
                    origin: "google:gemini-4-neon",
                },
            ],
            usage: { input: 100, output: 40, cacheRead: 20, reasoning: 12 },
        });
        expect(last.cost).toBeCloseTo((100 * 3 + 40 * 15 + 20 * 0.15) / 1e6);
    });
    it("sends signatures back on their parts and a placeholder on a foreign call", async () => {
        const served = serve("replay");
        const model = google("gemini-4-neon", { fetch: served.fetch });
        const first = done(await collect(model.stream(request, signal())));
        await collect(
            model.stream(
                {
                    ...request,
                    messages: [
                        ...request.messages,
                        {
                            role: "assistant",
                            content: [
                                { type: "text", text: "Earlier." },
                                {
                                    type: "thinking",
                                    thinking: "",
                                    signature: "text-sig",
                                    origin: "google:gemini-4-neon",
                                },
                                {
                                    type: "tool_use",
                                    id: "toolu_9",
                                    name: "lookup",
                                    input: { id: "7" },
                                },
                            ],
                        },
                        {
                            role: "user",
                            content: [
                                {
                                    type: "tool_result",
                                    tool_use_id: "toolu_9",
                                    content: "old",
                                    is_error: true,
                                },
                            ],
                        },
                        { role: "assistant", content: first.content },
                        {
                            role: "user",
                            content: [
                                {
                                    type: "tool_result",
                                    tool_use_id: "fc-1",
                                    content: "new",
                                    is_error: false,
                                },
                            ],
                        },
                    ],
                },
                signal(),
            ),
        );
        const contents = (JSON.parse(served.bodies[1]!) as { contents: unknown[] }).contents;
        expect(contents.slice(1)).toEqual([
            {
                role: "model",
                parts: [
                    { text: "Earlier.", thoughtSignature: "text-sig" },
                    {
                        functionCall: { id: "toolu_9", name: "lookup", args: { id: "7" } },
                        thoughtSignature: "skip_thought_signature_validator",
                    },
                ],
            },
            {
                role: "user",
                parts: [
                    {
                        functionResponse: {
                            id: "toolu_9",
                            name: "lookup",
                            response: { error: "old" },
                        },
                    },
                ],
            },
            {
                role: "model",
                parts: [
                    { text: "Checking the order.", thought: true },
                    {
                        functionCall: { id: "fc-1", name: "lookup", args: { id: "42" } },
                        thoughtSignature: "OWN-SIGNATURE-1",
                    },
                ],
            },
            {
                role: "user",
                parts: [
                    {
                        functionResponse: {
                            id: "fc-1",
                            name: "lookup",
                            response: { result: "new" },
                        },
                    },
                ],
            },
        ]);
    });
    it("maps finish reasons, blocked prompts and errors", async () => {
        expect(done(await run("refusal"))).toMatchObject({
            stop: "refusal",
            refusal: { category: "prohibited_content" },
        });
        expect(done(await run("blocked"))).toMatchObject({
            stop: "refusal",
            refusal: { category: "safety" },
        });
        await expect(run("malformed")).rejects.toMatchObject({ retryable: true });
        await expect(run("prepay")).rejects.toMatchObject({ status: 402, retryable: false });
        await expect(run("context_window")).rejects.toMatchObject({ code: "context_window" });
    });
    const streamed = (...events: object[]) =>
        google("gemini-4-neon", {
            apiKey: "k",
            fetch: async () =>
                new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")),
        }).stream(request, signal());
    const finished = (finishReason: string) => ({
        candidates: [{ content: { parts: [{ text: "Hi" }] }, finishReason }],
    });
    it("names a missing thought signature, retries too many calls, and classifies stream errors", async () => {
        await expect(
            collect(streamed(finished("MISSING_THOUGHT_SIGNATURE"))),
        ).rejects.toMatchObject({
            retryable: false,
            message: expect.stringContaining("thought signature"),
        });
        await expect(collect(streamed(finished("TOO_MANY_TOOL_CALLS")))).rejects.toMatchObject({
            retryable: true,
        });
        // A cut stream is no answer, however much text came first.
        await expect(
            collect(
                streamed({ candidates: [{ content: { parts: [{ text: "The answer is" }] } }] }),
            ),
        ).rejects.toMatchObject({ retryable: true, message: expect.stringContaining("finish") });
        await expect(
            collect(
                streamed({
                    error: { code: 403, status: "PERMISSION_DENIED", message: "No access" },
                }),
            ),
        ).rejects.toMatchObject({ retryable: false });
        await expect(
            collect(streamed({ error: { code: 503, status: "UNAVAILABLE", message: "busy" } })),
        ).rejects.toMatchObject({ retryable: true });
    });
    it("gives calls without ids an id no other turn uses", async () => {
        const call = {
            candidates: [
                {
                    content: { parts: [{ functionCall: { name: "lookup", args: {} } }] },
                    finishReason: "STOP",
                },
            ],
        };
        const ids = async () =>
            done(await collect(streamed(call))).content.flatMap((b) =>
                b.type === "tool_use" ? [b.id] : [],
            );
        const [first] = await ids();
        const [second] = await ids();
        expect(first).toMatch(/^call_/);
        expect(first).not.toBe(second);
    });
    it("prices Gemini 3.8 Flash at its new rates from 1 January 2027", async () => {
        const { vi } = await import("vitest");
        vi.useFakeTimers({ now: new Date("2027-01-01T00:00:00Z"), toFake: ["Date"] });
        try {
            expect(done(await run("closing", "gemini-3.8-flash")).cost).toBeCloseTo(
                (100 * 1.5 + 40 * 7.5 + 20 * 0.15) / 1e6,
            );
        } finally {
            vi.useRealTimers();
        }
        expect(done(await run("closing", "gemini-3.8-flash")).cost).toBeCloseTo(
            (100 * 0.75 + 40 * 3.75 + 20 * 0.075) / 1e6,
        );
    });
});
