import type { Pricing } from "../models/catalog.ts";
import {
    describeOutput,
    type Block,
    type Capabilities,
    type Effort,
    type Message,
    type ModelChunk,
    type ModelProvider,
    type Stop,
    type Usage,
} from "../core/engine.ts";
import { ModelError } from "../core/errors.ts";
import {
    effortFor,
    isObject,
    jsonEvents,
    num,
    own,
    parseArguments,
    post,
    pricing,
    str,
    strictSchema,
    toolId,
    unknownStop,
    type Fetch,
} from "./wire.ts";

// The Responses API wire, used by OpenAI and xAI. Calls are stateless (`store: false`), so each
// request sends the whole conversation, reasoning items included. Not exported from the package.

export type ResponsesSettings = {
    id: string;
    model: string;
    baseURL: string;
    apiKey: string | undefined;
    maxTokens: number | undefined;
    effort: Effort | undefined;
    thinking: "summarized" | "omitted" | undefined;
    cache: boolean;
    rates: Pricing | undefined;
    body: Record<string, unknown> | undefined;
    fetch: Fetch;
    // What the provider says a call cost, in dollars, when it reports one.
    billed?: (usage: Record<string, unknown>) => number | undefined;
    fallback?: Partial<Capabilities>;
};

// A reasoning item's id and encrypted content, kept as the thinking block's signature.
type Reasoning = { id: string; encrypted_content?: string };

function reasoningOf(signature: string): Reasoning | undefined {
    try {
        const value: unknown = JSON.parse(signature);
        return isObject(value) && typeof value.id === "string"
            ? {
                  id: value.id,
                  ...(typeof value.encrypted_content === "string"
                      ? { encrypted_content: value.encrypted_content }
                      : {}),
              }
            : undefined;
    } catch {
        return undefined;
    }
}

// The stored conversation as Responses input items, in order.
export function inputOf(messages: Message[], id: string): Record<string, unknown>[] {
    const items: Record<string, unknown>[] = [];
    for (const m of messages) {
        let text: string[] = [];
        let files: Record<string, unknown>[] = [];
        const flush = () => {
            if (!text.length && !files.length) return;
            items.push(
                m.role === "user"
                    ? {
                          role: "user",
                          content: [
                              ...(text.length
                                  ? [{ type: "input_text", text: text.join("\n") }]
                                  : []),
                              ...files,
                          ],
                      }
                    : { role: "assistant", content: text.join("") },
            );
            text = [];
            files = [];
        };
        for (const b of m.content) {
            switch (b.type) {
                case "text":
                    text.push(b.text);
                    break;
                case "file": {
                    const url = b.data ? `data:${b.mime};base64,${b.data}` : undefined;
                    if (!url || m.role !== "user") text.push(`[${b.name} (${b.mime})]`);
                    else if (b.mime.startsWith("image/"))
                        files.push({ type: "input_image", image_url: url });
                    else files.push({ type: "input_file", filename: b.name, file_data: url });
                    break;
                }
                case "thinking": {
                    const item = own(b, id) ? reasoningOf(b.signature) : undefined;
                    if (!item) break;
                    flush();
                    items.push({
                        type: "reasoning",
                        id: item.id,
                        summary: b.thinking ? [{ type: "summary_text", text: b.thinking }] : [],
                        ...(item.encrypted_content
                            ? { encrypted_content: item.encrypted_content }
                            : {}),
                    });
                    break;
                }
                case "redacted_thinking":
                    break;
                case "tool_use":
                    flush();
                    items.push({
                        type: "function_call",
                        ...(own(b, id) && b.signature ? { id: b.signature } : {}),
                        call_id: toolId(b.id),
                        name: b.name,
                        arguments: JSON.stringify(b.input ?? {}),
                    });
                    break;
                case "tool_result":
                    flush();
                    items.push({
                        type: "function_call_output",
                        call_id: toolId(b.tool_use_id),
                        output: b.content,
                    });
                    break;
            }
        }
        flush();
    }
    return items;
}

// Cache writes kept 12 hours, which OpenAI charges at twice the 30-minute write rate.
export function longWrites(raw: Record<string, unknown>): number {
    const input = isObject(raw.input_tokens_details) ? raw.input_tokens_details : {};
    const split = isObject(input.cache_write_tokens_details)
        ? input.cache_write_tokens_details
        : {};
    return num(split.ttl_12h_tokens);
}

export function usageOf(raw: Record<string, unknown>): Usage {
    const input = isObject(raw.input_tokens_details) ? raw.input_tokens_details : {};
    const output = isObject(raw.output_tokens_details) ? raw.output_tokens_details : {};
    const cacheRead = num(input.cached_tokens);
    const cacheWrite = num(input.cache_write_tokens);
    const reasoning = num(output.reasoning_tokens);
    return {
        // input_tokens counts cache reads and writes too.
        input: Math.max(0, num(raw.input_tokens) - cacheRead - cacheWrite),
        output: num(raw.output_tokens),
        cacheRead,
        cacheWrite,
        ...(reasoning ? { reasoning } : {}),
    };
}

export function responses(settings: ResponsesSettings): ModelProvider {
    const { id, model } = settings;
    const priced = pricing(id, settings.rates);
    // The second half of a 12-hour write, on top of the write rate `cost` already charged.
    const extraWrites = (raw: Record<string, unknown>) => {
        const long = longWrites(raw);
        return long ? priced.cost({ input: 0, output: 0, cacheWrite: long }) : 0;
    };
    const capabilities = priced.entry?.capabilities ?? {
        tools: true,
        output: true,
        ...settings.fallback,
    };
    return {
        id,
        capabilities,
        async *stream(request, signal): AsyncGenerator<ModelChunk> {
            const level = effortFor(capabilities, request.effort, settings.effort);
            const object = request.output?.type === "object" ? request.output : undefined;
            const format = object ? strictSchema(object) : undefined;
            const system =
                request.output && !object
                    ? request.system + "\n" + describeOutput(request.output)
                    : request.system;
            const summary = settings.thinking === "summarized";
            const body = {
                model,
                ...(system ? { instructions: system } : {}),
                input: inputOf(request.messages, id),
                ...(request.tools.length
                    ? {
                          tools: request.tools.map((t) => ({
                              type: "function",
                              name: t.name,
                              description: t.description,
                              parameters: { ...t.input_schema, type: "object" },
                              strict: false,
                          })),
                          tool_choice: request.toolChoice,
                      }
                    : {}),
                stream: true,
                store: false,
                include: ["reasoning.encrypted_content"],
                ...(level || summary
                    ? {
                          reasoning: {
                              ...(level ? { effort: level } : {}),
                              ...(summary ? { summary: "auto" } : {}),
                          },
                      }
                    : {}),
                ...(settings.maxTokens ? { max_output_tokens: settings.maxTokens } : {}),
                ...(format
                    ? {
                          text: {
                              format: {
                                  type: "json_schema",
                                  name: "output",
                                  schema: format.schema,
                                  strict: format.strict,
                              },
                          },
                      }
                    : {}),
                ...(settings.cache && request.cacheKey
                    ? { prompt_cache_key: request.cacheKey }
                    : {}),
                ...settings.body,
            };
            const stream = await post(
                id,
                settings.fetch,
                settings.baseURL.replace(/\/$/, "") + "/responses",
                settings.apiKey ? { authorization: "Bearer " + settings.apiKey } : {},
                body,
                signal,
            );
            const output: Record<string, unknown>[] = [];
            let final: Record<string, unknown> | undefined;
            let refused = "";
            for await (const { data } of jsonEvents(id, stream, signal)) {
                const type = str(data.type);
                if (type === "response.output_text.delta" && typeof data.delta === "string")
                    yield { type: "text", delta: data.delta };
                else if (
                    type === "response.reasoning_summary_text.delta" &&
                    typeof data.delta === "string"
                )
                    yield { type: "thinking", delta: data.delta };
                else if (type === "response.refusal.delta" && typeof data.delta === "string")
                    refused += data.delta;
                else if (type === "response.output_item.done" && isObject(data.item))
                    output.push(data.item);
                else if (
                    (type === "response.completed" || type === "response.incomplete") &&
                    isObject(data.response)
                )
                    final = data.response;
                else if (type === "response.failed" || type === "error") {
                    const error = isObject(data.response) ? data.response.error : data;
                    const detail = isObject(error) ? error : {};
                    const code = str(detail.code);
                    const message = str(detail.message);
                    const context = code === "context_length_exceeded";
                    throw new ModelError(
                        id,
                        `${id} failed${code ? " with " + code : ""}${message ? ": " + message.slice(0, 300) : ""}`,
                        {
                            retryable:
                                !context &&
                                (code === undefined ||
                                    code === "server_error" ||
                                    code === "rate_limit_exceeded" ||
                                    code === "server_is_overloaded"),
                            ...(context ? { code: "context_window" as const } : {}),
                        },
                    );
                }
            }
            if (!final)
                throw new ModelError(id, `${id} ended without a reply`, { retryable: true });
            // The completed response lists every item; the streamed ones are the fallback.
            const items = Array.isArray(final.output) ? final.output.filter(isObject) : output;
            const content: Block[] = [];
            for (const item of items) {
                if (item.type === "reasoning" && typeof item.id === "string") {
                    const summary = Array.isArray(item.summary) ? item.summary : [];
                    content.push({
                        type: "thinking",
                        thinking: summary
                            .map((s) => (isObject(s) ? (str(s.text) ?? "") : ""))
                            .join("\n\n"),
                        signature: JSON.stringify({
                            id: item.id,
                            ...(typeof item.encrypted_content === "string"
                                ? { encrypted_content: item.encrypted_content }
                                : {}),
                        }),
                        origin: id,
                    });
                } else if (item.type === "message" && Array.isArray(item.content)) {
                    for (const part of item.content.filter(isObject)) {
                        if (part.type === "output_text" && typeof part.text === "string")
                            content.push({ type: "text", text: part.text });
                        if (part.type === "refusal" && typeof part.refusal === "string")
                            refused ||= part.refusal;
                    }
                } else if (item.type === "function_call" && typeof item.call_id === "string") {
                    content.push({
                        type: "tool_use",
                        id: item.call_id,
                        name: str(item.name) ?? "",
                        input: parseArguments(str(item.arguments) ?? ""),
                        ...(typeof item.id === "string" ? { signature: item.id } : {}),
                        origin: id,
                    });
                }
            }
            const raw = isObject(final.usage) ? final.usage : {};
            const usage = usageOf(raw);
            const reason = isObject(final.incomplete_details)
                ? str(final.incomplete_details.reason)
                : undefined;
            let stop: Stop;
            if (refused || reason === "content_filter") stop = "refusal";
            else if (final.status === "incomplete")
                if (reason === "max_output_tokens") stop = "max_tokens";
                else throw unknownStop(id, reason ?? final.status);
            else if (final.status === "completed")
                stop = content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn";
            else throw unknownStop(id, final.status);
            yield {
                type: "done",
                stop,
                content,
                usage,
                cost: settings.billed?.(raw) ?? priced.cost(usage) + extraWrites(raw),
                ...(stop === "refusal"
                    ? {
                          refusal: {
                              ...(reason === "content_filter"
                                  ? { category: "content_filter" }
                                  : {}),
                              ...(refused ? { explanation: refused } : {}),
                          },
                      }
                    : {}),
            };
        },
    };
}
