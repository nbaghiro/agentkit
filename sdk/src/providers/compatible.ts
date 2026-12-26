import { randomUUID } from "node:crypto";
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
import { AgentkitError, ModelError } from "../core/errors.ts";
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

// How a Chat Completions server differs from OpenAI's. Each field has a default that suits
// most servers.
export type Quirks = {
    // Where streamed reasoning arrives. Default: "reasoning_content" or "reasoning", whichever
    // is sent.
    reasoning?: "reasoning_content" | "reasoning" | "reasoning_details";
    // When reasoning goes back with the assistant turn. Default "never".
    replayReasoning?: "with_tools" | "always" | "never";
    // Where effort goes. Default "reasoning_effort".
    effortField?: "reasoning_effort" | "reasoning.effort" | "none";
    // Whether the server takes tool_choice "none". Default true; without it the closing call
    // leaves tool_choice out and relies on the instruction the runtime adds.
    toolChoiceNone?: boolean;
    // How structured output is sent. Default "json_schema".
    structured?: "json_schema" | "json_object" | "none";
    // Ask for usage in the last chunk with stream_options. Default true.
    usageInStream?: boolean;
    // Error messages that mean the context is full.
    contextErrors?: string[];
    // Take a stream that closes without a finish_reason as a complete answer. Default false: such
    // a stream was most likely cut off, so the call fails and is retried.
    lenientFinish?: boolean;
};
export type CompatibleOptions = {
    // The provider part of the model id: "<name>:<model>".
    name: string;
    // The server's base URL, ending before /chat/completions.
    baseURL: string;
    apiKey?: string;
    maxTokens?: number;
    effort?: Effort;
    // Dollars per million tokens. Required unless the catalog lists the model.
    rates?: Pricing;
    capabilities?: Partial<Capabilities>;
    quirks?: Quirks;
    headers?: Record<string, string>;
    // Fields merged into the request body last.
    body?: Record<string, unknown>;
    fetch?: Fetch;
};
// Options presets pass on top of the public ones.
export type PresetOptions = CompatibleOptions & {
    // The server reports what a call cost, in dollars, in usage.cost.
    billed?: boolean;
    // Rates aren't needed: calls cost nothing or are billed by the server.
    free?: boolean;
    // Adds cache marks to the request when `cache` is on.
    mark?: (body: Record<string, unknown>) => void;
};

// The stored conversation as Chat Completions messages.
export function messagesOf(
    system: string,
    messages: Message[],
    id: string,
    quirks: Quirks,
): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = system ? [{ role: "system", content: system }] : [];
    for (const m of messages) {
        if (m.role === "user") {
            const text: string[] = [];
            const images: string[] = [];
            for (const b of m.content) {
                if (b.type === "tool_result")
                    out.push({
                        role: "tool",
                        tool_call_id: toolId(b.tool_use_id),
                        content: b.content,
                    });
                else if (b.type === "text") text.push(b.text);
                else if (b.type === "file" && b.data && b.mime.startsWith("image/"))
                    images.push(`data:${b.mime};base64,${b.data}`);
                else if (b.type === "file") text.push(`[${b.name} (${b.mime})]`);
            }
            if (images.length)
                out.push({
                    role: "user",
                    content: [
                        ...(text.length ? [{ type: "text", text: text.join("\n") }] : []),
                        ...images.map((url) => ({ type: "image_url", image_url: { url } })),
                    ],
                });
            else if (text.length) out.push({ role: "user", content: text.join("\n") });
            continue;
        }
        const text = m.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("");
        const calls = m.content.filter((b) => b.type === "tool_use");
        const thinking = m.content.filter(
            (b): b is Extract<Block, { type: "thinking" }> => b.type === "thinking" && own(b, id),
        );
        // A turn that held only thinking has nothing a Chat Completions server can take.
        if (!text && !calls.length) continue;
        const replay =
            quirks.replayReasoning === "always" ||
            (quirks.replayReasoning === "with_tools" && calls.length > 0);
        const reasoning: Record<string, unknown> = {};
        if (replay && thinking.length) {
            if (quirks.reasoning === "reasoning_details")
                reasoning.reasoning_details = thinking.flatMap((b) => {
                    try {
                        const details: unknown = JSON.parse(b.signature);
                        return Array.isArray(details) ? (details as unknown[]) : [];
                    } catch {
                        return [];
                    }
                });
            else
                reasoning[quirks.reasoning ?? "reasoning_content"] = thinking
                    .map((b) => b.thinking)
                    .join("");
        }
        out.push({
            role: "assistant",
            content: text || null,
            ...reasoning,
            ...(calls.length
                ? {
                      tool_calls: calls.map((c) => ({
                          id: toolId(c.id),
                          type: "function",
                          function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
                      })),
                  }
                : {}),
        });
    }
    return out;
}

export function usageOf(raw: Record<string, unknown>): Usage {
    const prompt = isObject(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {};
    const completion = isObject(raw.completion_tokens_details) ? raw.completion_tokens_details : {};
    const cacheRead = num(prompt.cached_tokens);
    const cacheWrite = num(prompt.cache_write_tokens) || num(raw.cache_write_tokens);
    const reasoning = num(completion.reasoning_tokens);
    return {
        input: Math.max(0, num(raw.prompt_tokens) - cacheRead - cacheWrite),
        output: num(raw.completion_tokens),
        cacheRead,
        cacheWrite,
        ...(reasoning ? { reasoning } : {}),
    };
}

export function compatible(model: string, options: PresetOptions): ModelProvider {
    if (!/^[a-z0-9_-]{1,64}$/.test(options.name ?? ""))
        throw new AgentkitError(
            "invalid_config",
            `Invalid provider name ${JSON.stringify(options.name)}: use lowercase letters, digits, "_" or "-"`,
        );
    if (typeof options.baseURL !== "string" || !options.baseURL)
        throw new AgentkitError("invalid_config", `${options.name}:${model} needs a baseURL`);
    const id = options.name + ":" + model;
    const priced = pricing(id, options.rates, options.free || options.billed);
    const capabilities = {
        tools: true,
        output: (options.quirks?.structured ?? "json_schema") === "json_schema",
        ...priced.entry?.capabilities,
        ...options.capabilities,
    };
    const quirks = options.quirks ?? {};
    const fetcher = options.fetch ?? fetch;
    const contextErrors = quirks.contextErrors ?? [];
    return {
        id,
        capabilities,
        async *stream(request, signal): AsyncGenerator<ModelChunk> {
            const level = effortFor(capabilities, request.effort, options.effort);
            const structured = quirks.structured ?? "json_schema";
            const object = request.output?.type === "object" ? request.output : undefined;
            const format = object && structured !== "none" ? strictSchema(object) : undefined;
            // json_object only asks for JSON, so the schema is described in the prompt as well.
            const system =
                request.output && (!format || structured === "json_object")
                    ? request.system + "\n" + describeOutput(request.output)
                    : request.system;
            const choice =
                request.toolChoice === "auto" || quirks.toolChoiceNone !== false
                    ? { tool_choice: request.toolChoice }
                    : {};
            const effortField = quirks.effortField ?? "reasoning_effort";
            const body: Record<string, unknown> = {
                model,
                messages: messagesOf(system, request.messages, id, quirks),
                ...(request.tools.length
                    ? {
                          tools: request.tools.map((t) => ({
                              type: "function",
                              function: {
                                  name: t.name,
                                  description: t.description,
                                  parameters: { ...t.input_schema, type: "object" },
                              },
                          })),
                          ...choice,
                      }
                    : {}),
                stream: true,
                ...(quirks.usageInStream === false
                    ? {}
                    : { stream_options: { include_usage: true } }),
                ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
                ...(level && effortField === "reasoning_effort" ? { reasoning_effort: level } : {}),
                ...(level && effortField === "reasoning.effort"
                    ? { reasoning: { effort: level } }
                    : {}),
                ...(format && structured === "json_schema"
                    ? {
                          response_format: {
                              type: "json_schema",
                              json_schema: {
                                  name: "output",
                                  schema: format.schema,
                                  strict: format.strict,
                              },
                          },
                      }
                    : {}),
                ...(format && structured === "json_object"
                    ? { response_format: { type: "json_object" } }
                    : {}),
            };
            if (request.cache) options.mark?.(body);
            Object.assign(body, options.body);
            const stream = await post(
                id,
                fetcher,
                options.baseURL.replace(/\/$/, "") + "/chat/completions",
                {
                    ...(options.apiKey ? { authorization: "Bearer " + options.apiKey } : {}),
                    ...options.headers,
                },
                body,
                signal,
                ({ message }) =>
                    contextErrors.some((text) => message?.includes(text))
                        ? { code: "context_window", retryable: false }
                        : undefined,
            );
            let text = "";
            let thinking = "";
            let refusal = "";
            const details: unknown[] = [];
            const calls = new Map<number, { id: string; name: string; args: string }>();
            let finish: string | undefined;
            let raw: Record<string, unknown> = {};
            for await (const { data } of jsonEvents(id, stream, signal)) {
                if (isObject(data.error)) {
                    const message = str(data.error.message);
                    const full = !!message && contextErrors.some((t) => message.includes(t));
                    throw new ModelError(
                        id,
                        `${id} failed${message ? ": " + message.slice(0, 300) : ""}`,
                        {
                            retryable: !full,
                            ...(full ? { code: "context_window" as const } : {}),
                        },
                    );
                }
                if (isObject(data.usage)) raw = data.usage;
                const choice: unknown = Array.isArray(data.choices)
                    ? (data.choices as unknown[])[0]
                    : undefined;
                if (!isObject(choice)) continue;
                finish = str(choice.finish_reason) ?? finish;
                const delta = isObject(choice.delta) ? choice.delta : {};
                if (typeof delta.content === "string" && delta.content) {
                    text += delta.content;
                    yield { type: "text", delta: delta.content };
                }
                if (typeof delta.refusal === "string") refusal += delta.refusal;
                const reasoned =
                    quirks.reasoning === "reasoning_details"
                        ? undefined
                        : (str(delta[quirks.reasoning ?? "reasoning_content"]) ??
                          (quirks.reasoning ? undefined : str(delta.reasoning)));
                if (Array.isArray(delta.reasoning_details)) {
                    details.push(...(delta.reasoning_details as unknown[]));
                    for (const d of delta.reasoning_details.filter(isObject)) {
                        const piece = str(d.text) ?? str(d.summary);
                        if (piece && quirks.reasoning === "reasoning_details") {
                            thinking += piece;
                            yield { type: "thinking", delta: piece };
                        }
                    }
                }
                if (reasoned) {
                    thinking += reasoned;
                    yield { type: "thinking", delta: reasoned };
                }
                if (Array.isArray(delta.tool_calls))
                    for (const call of delta.tool_calls.filter(isObject)) {
                        const index = typeof call.index === "number" ? call.index : calls.size;
                        const fn = isObject(call.function) ? call.function : {};
                        const entry = calls.get(index) ?? { id: "", name: "", args: "" };
                        entry.id ||= str(call.id) ?? "";
                        entry.name += str(fn.name) ?? "";
                        entry.args += str(fn.arguments) ?? "";
                        calls.set(index, entry);
                    }
            }
            const content: Block[] = [];
            // Calls without an id get one unique to this response, so turns don't reuse them.
            const nonce = randomUUID().slice(0, 8);
            if (thinking || details.length)
                content.push({
                    type: "thinking",
                    thinking,
                    signature: details.length ? JSON.stringify(details) : "",
                    origin: id,
                });
            if (text) content.push({ type: "text", text });
            for (const [index, call] of [...calls].sort((a, b) => a[0] - b[0]))
                content.push({
                    type: "tool_use",
                    id: call.id || `call_${nonce}_${index}`,
                    name: call.name,
                    input: parseArguments(call.args),
                });
            const usage = usageOf(raw);
            let stop: Stop;
            if (refusal || finish === "content_filter") stop = "refusal";
            else if (finish === "tool_calls" || (finish === "stop" && calls.size))
                stop = "tool_use";
            else if (
                finish === "stop" ||
                (finish === undefined && quirks.lenientFinish && (text || calls.size))
            )
                stop = calls.size ? "tool_use" : "end_turn";
            else if (finish === undefined)
                throw new ModelError(id, `${id}'s stream ended without a finish reason`, {
                    retryable: true,
                });
            else if (finish === "length") stop = "max_tokens";
            else throw unknownStop(id, finish);
            // OpenRouter's cost is what it charged; with your own provider key (BYOK) the
            // provider's charge comes separately as upstream_inference_cost.
            const costDetails = isObject(raw.cost_details) ? raw.cost_details : {};
            const billed =
                options.billed && typeof raw.cost === "number"
                    ? raw.cost + num(costDetails.upstream_inference_cost)
                    : undefined;
            yield {
                type: "done",
                stop,
                content,
                usage,
                cost: billed !== undefined && Number.isFinite(billed) ? billed : priced.cost(usage),
                ...(stop === "refusal"
                    ? {
                          refusal: {
                              ...(finish === "content_filter"
                                  ? { category: "content_filter" }
                                  : {}),
                              ...(refusal ? { explanation: refusal } : {}),
                          },
                      }
                    : {}),
            };
        },
    };
}

// Any OpenAI-compatible Chat Completions server. Its model id is "<name>:<model>".
export function openaiCompatible(model: string, options: CompatibleOptions): ModelProvider {
    return compatible(model, options);
}
