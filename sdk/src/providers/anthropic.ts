import type Anthropic from "@anthropic-ai/sdk";
import type * as AnthropicSdk from "@anthropic-ai/sdk";
import type * as SchemaTransform from "@anthropic-ai/sdk/lib/transform-json-schema";
import type { Pricing } from "../models/catalog.ts";
import {
    describeOutput,
    type Block,
    type Effort,
    type Message,
    type ModelProvider,
    type Stop,
} from "../core/engine.ts";
import { ModelError } from "../core/errors.ts";
import { effortFor, pricing, toolId } from "./wire.ts";

// @anthropic-ai/sdk is an optional peer, loaded on the first call, so importing this module
// works without it installed.
type Loaded = {
    Anthropic: typeof Anthropic;
    transform: typeof SchemaTransform.transformJSONSchema;
};
let loading: Promise<Loaded> | undefined;
function loadSdk(): Promise<Loaded> {
    loading ??= Promise.all([
        import("@anthropic-ai/sdk") as Promise<typeof AnthropicSdk>,
        import("@anthropic-ai/sdk/lib/transform-json-schema"),
    ]).then(
        ([sdk, schema]) => ({ Anthropic: sdk.default, transform: schema.transformJSONSchema }),
        (error: unknown) => {
            loading = undefined;
            throw error;
        },
    );
    return loading;
}
// Node says ERR_MODULE_NOT_FOUND, bundlers' own loaders MODULE_NOT_FOUND.
export const missingModule = (error: unknown) =>
    error instanceof Error &&
    "code" in error &&
    (error.code === "ERR_MODULE_NOT_FOUND" || error.code === "MODULE_NOT_FOUND");

export type AnthropicOptions = {
    apiKey?: string;
    baseURL?: string;
    maxRetries?: number;
    // An existing client, for custom fetch, headers or credentials. Replaces the fields above.
    client?: Anthropic;
    maxTokens?: number;
    effort?: Effort;
    // "summarized" streams readable thinking; current models omit thinking text by default.
    thinking?: "summarized" | "omitted";
    // Mark the tools, system prompt and conversation for prompt caching. Default true.
    cache?: boolean;
    rates?: Pricing;
};
// Thinking from another provider is dropped, and fields Anthropic doesn't take are left out.
// Thinking without an origin came from Anthropic, as did all of it before origins were kept.
const ours = (origin: string | undefined) =>
    origin === undefined || origin.startsWith("anthropic:");
const IMAGES = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;
function replay(messages: Message[]) {
    return messages
        .map((m) => ({
            role: m.role,
            content: m.content.flatMap((b): Anthropic.ContentBlockParam[] => {
                switch (b.type) {
                    case "text":
                        return [b];
                    case "file": {
                        const note = { type: "text" as const, text: `[${b.name} (${b.mime})]` };
                        if (!b.data) return [note];
                        if (b.mime === "application/pdf")
                            return [
                                {
                                    type: "document",
                                    source: { type: "base64", media_type: b.mime, data: b.data },
                                },
                            ];
                        const media = IMAGES.find((t) => t === b.mime);
                        return media
                            ? [
                                  {
                                      type: "image",
                                      source: { type: "base64", media_type: media, data: b.data },
                                  },
                              ]
                            : [note];
                    }
                    case "thinking":
                        return ours(b.origin)
                            ? [{ type: "thinking", thinking: b.thinking, signature: b.signature }]
                            : [];
                    case "redacted_thinking":
                        return ours(b.origin) ? [{ type: "redacted_thinking", data: b.data }] : [];
                    case "tool_use":
                        return [
                            { type: "tool_use", id: toolId(b.id), name: b.name, input: b.input },
                        ];
                    case "tool_result":
                        return [{ ...b, tool_use_id: toolId(b.tool_use_id) }];
                }
            }),
        }))
        .filter((m) => m.content.length);
}
const stops: Record<string, Stop> = {
    end_turn: "end_turn",
    stop_sequence: "end_turn",
    tool_use: "tool_use",
    max_tokens: "max_tokens",
    model_context_window_exceeded: "context_window",
    refusal: "refusal",
    pause_turn: "pause_turn",
};
const ephemeral = { type: "ephemeral" } as const;

function failure(sdk: typeof Anthropic, id: string, error: unknown): ModelError {
    if (error instanceof ModelError) return error;
    if (error instanceof sdk.APIError) {
        const body = error.error as { error?: { type?: unknown; message?: unknown } } | undefined;
        const type = typeof body?.error?.type === "string" ? body.error.type : undefined;
        const detail = typeof body?.error?.message === "string" ? body.error.message : undefined;
        const status = typeof error.status === "number" ? error.status : undefined;
        const retryable =
            error instanceof sdk.APIConnectionError ||
            status === undefined ||
            status === 408 ||
            status === 409 ||
            status === 429 ||
            status >= 500 ||
            type === "overloaded_error" ||
            type === "api_error";
        const what = [status, type].filter((v) => v !== undefined).join(" ");
        const full = status === 400 && /prompt is too long|context window/i.test(detail ?? "");
        return new ModelError(
            id,
            `${id} returned ${what || "an error"}${detail ? ": " + detail.slice(0, 300) : ""}`,
            {
                ...(status === undefined ? {} : { status }),
                retryable: retryable && !full,
                ...(full ? { code: "context_window" as const } : {}),
                cause: error,
            },
        );
    }
    // Anything else broke the stream partway, such as a reset connection.
    return new ModelError(
        id,
        `${id} failed (${error instanceof Error ? error.name : "error"}); the connection was cut`,
        { retryable: true, cause: error },
    );
}

export function anthropic(model: string, options: AnthropicOptions = {}): ModelProvider {
    const {
        maxTokens = 64_000,
        effort,
        thinking,
        cache = true,
        rates: custom,
        client: given,
        ...config
    } = options;
    const id = "anthropic:" + model;
    const priced = pricing(id, custom);
    const capabilities = priced.entry?.capabilities ?? { tools: true, output: true };
    let client = given;
    return {
        id,
        capabilities,
        async *stream(request, signal) {
            const tools = request.tools.map((t, i) => ({
                ...t,
                input_schema: { ...t.input_schema, type: "object" as const },
                ...(cache && i === request.tools.length - 1 ? { cache_control: ephemeral } : {}),
            }));
            // Structured output needs an object at the top level; other shapes go in the prompt.
            const format = request.output?.type === "object" ? request.output : undefined;
            const system =
                request.output && !format
                    ? request.system + "\n" + describeOutput(request.output)
                    : request.system;
            const level = effortFor(capabilities, request.effort, effort);
            let sdk: Loaded;
            try {
                sdk = await loadSdk();
            } catch (error) {
                throw new ModelError(
                    id,
                    missingModule(error)
                        ? `Install @anthropic-ai/sdk to use ${id}`
                        : `${id}: @anthropic-ai/sdk couldn't be loaded`,
                    { cause: error },
                );
            }
            client ??= new sdk.Anthropic({ maxRetries: 3, ...config });
            let message: Anthropic.Message;
            try {
                const stream = client.messages.stream(
                    {
                        model,
                        max_tokens: maxTokens,
                        ...(system
                            ? {
                                  system: [
                                      {
                                          type: "text",
                                          text: system,
                                          ...(cache ? { cache_control: ephemeral } : {}),
                                      },
                                  ],
                              }
                            : {}),
                        messages: replay(request.messages),
                        tools,
                        ...(tools.length ? { tool_choice: { type: request.toolChoice } } : {}),
                        ...(thinking ? { thinking: { type: "adaptive", display: thinking } } : {}),
                        ...(level || format
                            ? {
                                  output_config: {
                                      ...(level ? { effort: level } : {}),
                                      ...(format
                                          ? {
                                                format: {
                                                    type: "json_schema",
                                                    schema: sdk.transform(format),
                                                },
                                            }
                                          : {}),
                                  },
                              }
                            : {}),
                        ...(cache && request.cache ? { cache_control: ephemeral } : {}),
                    },
                    { signal },
                );
                for await (const event of stream) {
                    if (event.type !== "content_block_delta") continue;
                    const delta = event.delta;
                    if (delta.type === "text_delta") yield { type: "text", delta: delta.text };
                    if (delta.type === "thinking_delta")
                        yield { type: "thinking", delta: delta.thinking };
                }
                message = await stream.finalMessage();
            } catch (error) {
                signal.throwIfAborted();
                throw failure(sdk.Anthropic, id, error);
            }
            const stop = message.stop_reason ? stops[message.stop_reason] : undefined;
            if (!stop)
                throw new ModelError(id, `${id} stopped with "${String(message.stop_reason)}"`);
            const details = message.stop_details;
            const usage = {
                input: message.usage.input_tokens,
                output: message.usage.output_tokens,
                cacheRead: message.usage.cache_read_input_tokens ?? 0,
                cacheWrite: message.usage.cache_creation_input_tokens ?? 0,
            };
            yield {
                type: "done",
                content: (message.content as Block[]).map((b) =>
                    b.type === "thinking" || b.type === "redacted_thinking"
                        ? { ...b, origin: id }
                        : b,
                ),
                stop,
                usage,
                cost: priced.cost(usage),
                ...(stop === "refusal" && details
                    ? {
                          refusal: {
                              ...(details.category ? { category: details.category } : {}),
                              ...(details.explanation ? { explanation: details.explanation } : {}),
                          },
                      }
                    : {}),
            };
        },
    };
}
