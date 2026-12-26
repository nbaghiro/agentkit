import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { anthropic, missingModule } from "../../../sdk/src/providers/anthropic.ts";
import { ModelError } from "../../../sdk/src/core/errors.ts";
import { providerContract, type Scenario } from "../../../sdk/src/testing.ts";
import type { ModelChunk, ModelRequest } from "../../../sdk/src/core/engine.ts";

type Body = Record<string, unknown>;
function fake(reply: Partial<Anthropic.Message> | Error, deltas: string[] = []) {
    const bodies: Body[] = [];
    const client = {
        messages: {
            stream(body: Body) {
                bodies.push(body);
                return {
                    async *[Symbol.asyncIterator]() {
                        for (const text of deltas)
                            yield {
                                type: "content_block_delta",
                                index: 0,
                                delta: { type: "text_delta", text },
                            };
                        if (reply instanceof Error) throw reply;
                    },
                    async finalMessage() {
                        return {
                            content: [],
                            stop_reason: "end_turn",
                            stop_details: null,
                            usage: {
                                input_tokens: 10,
                                output_tokens: 5,
                                cache_read_input_tokens: 3,
                                cache_creation_input_tokens: 2,
                            },
                            ...reply,
                        };
                    },
                };
            },
        },
    };
    return { bodies, client: client as unknown as Anthropic };
}
const request: ModelRequest = {
    system: "Be brief.",
    messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
    tools: [
        { name: "a", description: "A", input_schema: { type: "object" } },
        { name: "b", description: "B", input_schema: { type: "object" } },
    ],
    toolChoice: "auto",
    cache: true,
};
async function collect(stream: AsyncIterable<ModelChunk>) {
    const chunks: ModelChunk[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    return chunks;
}

describe("anthropic", () => {
    it("sends room to think, effort, thinking display, cache marks and structured output", async () => {
        const { bodies, client } = fake({});
        const model = anthropic("claude-opus-5-5", {
            client,
            effort: "high",
            thinking: "summarized",
        });
        expect(model.capabilities?.output).toBe(true);
        const output = {
            type: "object",
            properties: { n: { type: "number", minimum: 1 } },
            required: ["n"],
        };
        await collect(
            model.stream({ ...request, output, effort: "low" }, new AbortController().signal),
        );
        const body = bodies[0]!;
        expect(body).toMatchObject({
            model: "claude-opus-5-5",
            max_tokens: 64000,
            system: [{ type: "text", text: "Be brief.", cache_control: { type: "ephemeral" } }],
            tool_choice: { type: "auto" },
            thinking: { type: "adaptive", display: "summarized" },
            cache_control: { type: "ephemeral" },
            output_config: {
                effort: "low",
                format: { type: "json_schema", schema: { additionalProperties: false } },
            },
        });
        const tools = body.tools as Body[];
        expect(tools[0]).not.toHaveProperty("cache_control");
        expect(tools[1]).toMatchObject({ cache_control: { type: "ephemeral" } });
    });
    it("keeps the closing call's tools with tool choice none and skips the conversation mark", async () => {
        const { bodies, client } = fake({});
        await collect(
            anthropic("claude-sonnet-5-5", { client, cache: true }).stream(
                { ...request, toolChoice: "none", cache: false },
                new AbortController().signal,
            ),
        );
        expect(bodies[0]).toMatchObject({ tool_choice: { type: "none" } });
        expect(bodies[0]).not.toHaveProperty("cache_control");
        expect(bodies[0]).not.toHaveProperty("output_config");
    });
    it("maps stops and keeps refusal details and cache usage", async () => {
        const { client } = fake({
            stop_reason: "refusal",
            stop_details: { type: "refusal", category: "cyber", explanation: "Exploit" },
            content: [{ type: "text", text: "I can't", citations: null }],
        });
        const chunks = await collect(
            anthropic("claude-opus-5-5", { client }).stream(request, new AbortController().signal),
        );
        expect(chunks.at(-1)).toEqual({
            type: "done",
            stop: "refusal",
            refusal: { category: "cyber", explanation: "Exploit" },
            content: [{ type: "text", text: "I can't", citations: null }],
            usage: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2 },
            cost: (10 * 4 + 5 * 20 + 3 * 0.2 + 2 * 5) / 1e6,
        });
        const full = fake({ stop_reason: "model_context_window_exceeded" });
        const last = await collect(
            anthropic("claude-opus-5-5", { client: full.client }).stream(
                request,
                new AbortController().signal,
            ),
        );
        expect(last.at(-1)).toMatchObject({ stop: "context_window" });
    });
    it("turns API errors into model errors with status and whether to retry", async () => {
        const overloaded = new Anthropic.APIError(
            529,
            { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
            undefined,
            new Headers(),
        );
        const auth = new Anthropic.AuthenticationError(
            401,
            {
                type: "error",
                error: { type: "authentication_error", message: "invalid x-api-key" },
            },
            undefined,
            new Headers(),
        );
        for (const [error, retryable] of [
            [overloaded, true],
            [auth, false],
        ] as const) {
            const { client } = fake(error, ["Half"]);
            const stream = anthropic("claude-opus-5-5", { client }).stream(
                request,
                new AbortController().signal,
            );
            const failure = await collect(stream).catch((e: unknown) => e);
            expect(failure).toBeInstanceOf(ModelError);
            expect(failure).toMatchObject({ retryable, status: error.status, code: "model_error" });
        }
        const { client } = fake(auth);
        await expect(
            collect(
                anthropic("claude-opus-5-5", { client }).stream(
                    request,
                    new AbortController().signal,
                ),
            ),
        ).rejects.toThrow(
            "anthropic:claude-opus-5-5 returned 401 authentication_error: invalid x-api-key",
        );
    });
    it("prices long Haiku prompts at the higher rate and requires rates for unknown models", async () => {
        const costOf = async (model: string, usage: Record<string, number>) => {
            const { client } = fake({ usage: { ...usage } as unknown as Anthropic.Usage });
            const chunks = await collect(
                anthropic(model, { client }).stream(request, new AbortController().signal),
            );
            const done = chunks.at(-1);
            return done?.type === "done" ? done.cost : NaN;
        };
        expect(
            await costOf("claude-haiku-5-5", { input_tokens: 100_000, output_tokens: 0 }),
        ).toBeCloseTo(0.01);
        expect(
            await costOf("claude-haiku-5-5", {
                input_tokens: 50_000,
                output_tokens: 1000,
                cache_read_input_tokens: 60_000,
            }),
        ).toBeCloseTo((50_000 * 0.5 + 1000 * 2.5 + 60_000 * 0.05) / 1e6);
        const million = {
            input_tokens: 1e6,
            output_tokens: 1e6,
            cache_read_input_tokens: 1e6,
            cache_creation_input_tokens: 1e6,
        };
        const prices = await Promise.all(
            ["claude-fable-5-2", "claude-opus-5-6", "claude-sonnet-5-5"].map((m) =>
                costOf(m, million),
            ),
        );
        expect(prices).toEqual([8 + 40 + 0.2 + 10, 4 + 20 + 0.2 + 5, 2 + 10 + 0.1 + 2.5]);
        const { client } = fake({});
        expect(() => anthropic("claude-unknown", { client })).toThrow(
            "anthropic:claude-unknown isn't in the model catalog: pass rates",
        );
        expect(anthropic("claude-unknown", { client, rates: { input: 1, output: 2 } }).id).toBe(
            "anthropic:claude-unknown",
        );
    });
    it("sends back only Anthropic's own thinking and maps foreign tool ids", async () => {
        const { bodies, client } = fake({
            content: [{ type: "thinking", thinking: "t", signature: "s" }],
        });
        const chunks = await collect(
            anthropic("claude-opus-5-6", { client }).stream(
                {
                    ...request,
                    messages: [
                        { role: "user", content: [{ type: "text", text: "Hi" }] },
                        {
                            role: "assistant",
                            content: [
                                { type: "thinking", thinking: "old", signature: "a" },
                                {
                                    type: "thinking",
                                    thinking: "mine",
                                    signature: "b",
                                    origin: "anthropic:claude-opus-5-5",
                                },
                                {
                                    type: "thinking",
                                    thinking: "theirs",
                                    signature: "c",
                                    origin: "openai:gpt-6.1-terra",
                                },
                                {
                                    type: "tool_use",
                                    id: "call.1/x",
                                    name: "a",
                                    input: {},
                                    signature: "sig",
                                    origin: "google:gemini-4-neon",
                                },
                            ],
                        },
                        {
                            role: "user",
                            content: [
                                {
                                    type: "tool_result",
                                    tool_use_id: "call.1/x",
                                    content: "ok",
                                    is_error: false,
                                },
                            ],
                        },
                    ],
                },
                new AbortController().signal,
            ),
        );
        const sent = bodies[0]!.messages as { content: Record<string, unknown>[] }[];
        expect(sent[1]!.content.map((b) => b.signature ?? b.id)).toEqual([
            "a",
            "b",
            expect.stringMatching(/^call_1_x_[0-9a-f]{16}$/),
        ]);
        expect(sent[1]!.content[2]).not.toHaveProperty("origin");
        expect(sent[2]!.content[0]!.tool_use_id).toBe(sent[1]!.content[2]!.id);
        expect(chunks.at(-1)).toMatchObject({
            content: [{ type: "thinking", origin: "anthropic:claude-opus-5-6" }],
        });
    });
});

type Reply = Partial<Anthropic.Message> | Error | "wait";
// A fake client that plays one reply per call, for the provider contract.
function sequence(replies: Reply[]) {
    const bodies: string[] = [];
    const client = {
        messages: {
            stream(body: Body, { signal }: { signal: AbortSignal }) {
                bodies.push(JSON.stringify(body));
                const reply = replies[bodies.length - 1] ?? replies.at(-1)!;
                const message = reply instanceof Error || reply === "wait" ? {} : reply;
                return {
                    async *[Symbol.asyncIterator]() {
                        if (reply === "wait")
                            await new Promise((_, reject) =>
                                signal.addEventListener("abort", () =>
                                    reject(new Error("Aborted")),
                                ),
                            );
                        if (reply instanceof Error) throw reply;
                        for (const b of message.content ?? [])
                            if (b.type === "text")
                                yield {
                                    type: "content_block_delta",
                                    index: 0,
                                    delta: { type: "text_delta", text: b.text },
                                };
                    },
                    async finalMessage() {
                        return {
                            content: [],
                            stop_reason: "end_turn",
                            stop_details: null,
                            usage: { input_tokens: 10, output_tokens: 5 },
                            ...message,
                        };
                    },
                };
            },
        },
    };
    return { bodies, client: client as unknown as Anthropic };
}
const text = (t: string) => ({ content: [{ type: "text" as const, text: t, citations: null }] });
const lookup = (id: string) => ({
    type: "tool_use" as const,
    id,
    name: "lookup",
    input: { id: "42" },
    caller: { type: "direct" as const },
});
const answer = text("Order 42 shipped.");
const SCENARIOS: Record<Scenario, Reply[]> = {
    text: [answer],
    tool_call: [{ content: [lookup("toolu_1")], stop_reason: "tool_use" }, answer],
    tool_calls: [{ content: [lookup("toolu_1"), lookup("toolu_2")], stop_reason: "tool_use" }],
    closing: [answer],
    output: [text("{\"answer\":\"shipped\"}")],
    refusal: [{ ...text(""), stop_reason: "refusal" }],
    max_tokens: [{ ...text("Order 42 shi"), stop_reason: "max_tokens" }],
    context_window: [{ ...text(""), stop_reason: "model_context_window_exceeded" }],
    retryable: [
        new Anthropic.APIError(
            529,
            { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
            undefined,
            new Headers(),
        ),
    ],
    fatal: [
        new Anthropic.AuthenticationError(
            401,
            {
                type: "error",
                error: { type: "authentication_error", message: "invalid x-api-key" },
            },
            undefined,
            new Headers(),
        ),
    ],
    abort: ["wait"],
    replay: [
        {
            content: [
                { type: "thinking", thinking: "Checking.", signature: "OWN-SIGNATURE-1" },
                lookup("toolu_1"),
            ],
            stop_reason: "tool_use",
        },
        answer,
    ],
    sibling: [
        {
            content: [
                { type: "thinking", thinking: "Checking.", signature: "OWN-SIGNATURE-1" },
                lookup("toolu_1"),
            ],
            stop_reason: "tool_use",
        },
        answer,
    ],
    // What the SDK throws when the socket goes, and when a stream ends before message_stop.
    dropped: [new TypeError("terminated")],
    unfinished: [new Error("stream ended without producing a Message with role=assistant")],
};
describe("loading the SDK", () => {
    it("knows a missing module by Node's code and by bundlers' code", () => {
        const coded = (code: string) => Object.assign(new Error("missing"), { code });
        expect(missingModule(coded("ERR_MODULE_NOT_FOUND"))).toBe(true);
        expect(missingModule(coded("MODULE_NOT_FOUND"))).toBe(true);
        expect(missingModule(coded("EACCES"))).toBe(false);
        expect(missingModule("missing")).toBe(false);
    });
});
describe("anthropic contract", () => {
    for (const c of providerContract({
        make(scenario) {
            const { bodies, client } = sequence(SCENARIOS[scenario]);
            return { provider: anthropic("claude-sonnet-5-6", { client }), sent: () => bodies };
        },
    }))
        it(c.name, c.run);
});
