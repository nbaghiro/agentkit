import { randomUUID } from "node:crypto";
import type { Pricing } from "../models/catalog.ts";
import {
    describeOutput,
    type Block,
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
    post,
    pricing,
    str,
    toolId,
    unknownStop,
    type Fetch,
} from "./wire.ts";

// Fields of a generateContent request that agentkit doesn't set itself, merged into the body
// last. `generationConfig` is merged one level deep.
export type GoogleBody = {
    safetySettings?: { category: string; threshold: string }[];
    cachedContent?: string;
    labels?: Record<string, string>;
    generationConfig?: {
        stopSequences?: string[];
        seed?: number;
        candidateCount?: number;
        mediaResolution?: string;
        responseLogprobs?: boolean;
        logprobs?: number;
    };
};
export type GoogleOptions = {
    // Default GEMINI_API_KEY, then GOOGLE_API_KEY.
    apiKey?: string;
    // Default https://generativelanguage.googleapis.com/v1beta.
    baseURL?: string;
    maxTokens?: number;
    effort?: Effort;
    // "summarized" streams thought summaries.
    thinking?: "summarized" | "omitted";
    rates?: Pricing;
    body?: GoogleBody;
    fetch?: Fetch;
};

// Lets history from another model through the check that every function call in the current
// turn carries a thought signature. Documented by Google for injected history.
const FOREIGN_SIGNATURE = "skip_thought_signature_validator";

const REFUSALS = new Set([
    "SAFETY",
    "RECITATION",
    "LANGUAGE",
    "BLOCKLIST",
    "PROHIBITED_CONTENT",
    "SPII",
    "IMAGE_SAFETY",
    "IMAGE_PROHIBITED_CONTENT",
    "IMAGE_RECITATION",
    "IMAGE_OTHER",
]);
// Finishes that may not happen again on the same request.
const RETRY = new Set([
    "MALFORMED_FUNCTION_CALL",
    "MALFORMED_RESPONSE",
    "UNEXPECTED_TOOL_CALL",
    "TOO_MANY_TOOL_CALLS",
]);
const CONTEXT = /context is too long|too large|exceeds the maximum number of tokens/i;

// An error object Google sends in the stream, judged by the same rules as an HTTP error.
function streamError(id: string, error: Record<string, unknown>): ModelError {
    const message = str(error.message);
    const status = typeof error.code === "number" ? error.code : undefined;
    const kind = str(error.status);
    const context = CONTEXT.test(message ?? "");
    const quota = status === 402 || (kind === "RESOURCE_EXHAUSTED" && status !== 429);
    const retryable =
        !context &&
        !quota &&
        (status === undefined ||
            status === 408 ||
            status === 409 ||
            status === 429 ||
            status >= 500);
    return new ModelError(id, `${id} failed${message ? ": " + message.slice(0, 300) : ""}`, {
        retryable,
        ...(status === undefined ? {} : { status }),
        ...(context ? { code: "context_window" as const } : {}),
    });
}

type Part = Record<string, unknown>;

export function contentsOf(messages: Message[], id: string) {
    const names = new Map<string, string>();
    for (const m of messages)
        for (const b of m.content) if (b.type === "tool_use") names.set(b.id, b.name);
    return messages
        .map((m) => {
            const parts: Part[] = [];
            let signed = false;
            for (const b of m.content) {
                switch (b.type) {
                    case "text":
                        if (b.text) parts.push({ text: b.text });
                        break;
                    case "file":
                        parts.push(
                            b.data
                                ? { inlineData: { mimeType: b.mime, data: b.data } }
                                : { text: `[${b.name} (${b.mime})]` },
                        );
                        break;
                    case "thinking": {
                        if (!own(b, id)) break;
                        const previous = parts.at(-1);
                        // A signature that came on a text part is kept as an empty thinking
                        // block after it, and goes back on that part.
                        if (!b.thinking && b.signature && previous && "text" in previous)
                            previous.thoughtSignature = b.signature;
                        else if (b.thinking)
                            parts.push({
                                text: b.thinking,
                                thought: true,
                                ...(b.signature ? { thoughtSignature: b.signature } : {}),
                            });
                        break;
                    }
                    case "redacted_thinking":
                        break;
                    case "tool_use": {
                        const mine = own(b, id);
                        const signature = mine
                            ? b.signature
                            : signed
                              ? undefined
                              : FOREIGN_SIGNATURE;
                        signed = true;
                        parts.push({
                            functionCall: {
                                id: toolId(b.id),
                                name: b.name,
                                args: isObject(b.input) ? b.input : { value: b.input },
                            },
                            ...(signature ? { thoughtSignature: signature } : {}),
                        });
                        break;
                    }
                    case "tool_result":
                        parts.push({
                            functionResponse: {
                                id: toolId(b.tool_use_id),
                                name: names.get(b.tool_use_id) ?? "tool",
                                response: b.is_error ? { error: b.content } : { result: b.content },
                            },
                        });
                        break;
                }
            }
            return { role: m.role === "user" ? "user" : "model", parts };
        })
        .filter((c) => c.parts.length);
}

export function usageOf(raw: Record<string, unknown>): Usage {
    const cacheRead = num(raw.cachedContentTokenCount);
    const reasoning = num(raw.thoughtsTokenCount);
    return {
        // promptTokenCount includes cached tokens.
        input: Math.max(
            0,
            num(raw.promptTokenCount) + num(raw.toolUsePromptTokenCount) - cacheRead,
        ),
        // candidatesTokenCount leaves thinking out; both are billed as output.
        output: num(raw.candidatesTokenCount) + reasoning,
        cacheRead,
        ...(reasoning ? { reasoning } : {}),
    };
}

export function google(model: string, options: GoogleOptions = {}): ModelProvider {
    const id = "google:" + model;
    const priced = pricing(id, options.rates);
    const capabilities = priced.entry?.capabilities ?? { tools: true, output: true };
    const fetcher = options.fetch ?? fetch;
    const apiKey = options.apiKey ?? (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY);
    const url =
        (options.baseURL ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, "") +
        `/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    return {
        id,
        capabilities,
        async *stream(request, signal): AsyncGenerator<ModelChunk> {
            const level = effortFor(capabilities, request.effort, options.effort);
            // Structured output with tools is a preview on Gemini, so it's enforced only on a
            // call without tools; otherwise the schema is described in the prompt.
            const format =
                request.output?.type === "object" && !request.tools.length
                    ? request.output
                    : undefined;
            const system =
                request.output && !format
                    ? request.system + "\n" + describeOutput(request.output)
                    : request.system;
            const summary = options.thinking === "summarized";
            const { generationConfig: extra, ...rest } = options.body ?? {};
            const body = {
                ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
                contents: contentsOf(request.messages, id),
                ...(request.tools.length
                    ? {
                          tools: [
                              {
                                  functionDeclarations: request.tools.map((t) => ({
                                      name: t.name,
                                      description: t.description,
                                      parametersJsonSchema: { ...t.input_schema, type: "object" },
                                  })),
                              },
                          ],
                          toolConfig: {
                              functionCallingConfig: {
                                  mode: request.toolChoice === "none" ? "NONE" : "AUTO",
                              },
                          },
                      }
                    : {}),
                generationConfig: {
                    ...(options.maxTokens ? { maxOutputTokens: options.maxTokens } : {}),
                    ...(level || summary
                        ? {
                              thinkingConfig: {
                                  ...(level ? { thinkingLevel: level } : {}),
                                  ...(summary ? { includeThoughts: true } : {}),
                              },
                          }
                        : {}),
                    // The REST form in Google's structured output guide.
                    ...(format
                        ? {
                              responseFormat: {
                                  text: { mimeType: "APPLICATION_JSON", schema: format },
                              },
                          }
                        : {}),
                    ...extra,
                },
                ...rest,
            };
            const stream = await post(
                id,
                fetcher,
                url,
                apiKey ? { "x-goog-api-key": apiKey } : {},
                body,
                signal,
                ({ status, type, message }) =>
                    // Google documents an over-long input only as a 500 or 504 message.
                    CONTEXT.test(message ?? "")
                        ? { code: "context_window", retryable: false }
                        : status === 402 || (type === "RESOURCE_EXHAUSTED" && status !== 429)
                          ? { retryable: false }
                          : undefined,
            );
            const content: Block[] = [];
            let finish: string | undefined;
            let blocked: string | undefined;
            let raw: Record<string, unknown> = {};
            let calls = 0;
            // Calls without an id get one unique to this response, so turns don't reuse them.
            const nonce = randomUUID().slice(0, 8);
            for await (const { data } of jsonEvents(id, stream, signal)) {
                if (isObject(data.error)) throw streamError(id, data.error);
                if (isObject(data.usageMetadata)) raw = data.usageMetadata;
                if (isObject(data.promptFeedback))
                    blocked = str(data.promptFeedback.blockReason) ?? blocked;
                const candidate: unknown = Array.isArray(data.candidates)
                    ? (data.candidates as unknown[])[0]
                    : undefined;
                if (!isObject(candidate)) continue;
                finish = str(candidate.finishReason) ?? finish;
                const parts =
                    isObject(candidate.content) && Array.isArray(candidate.content.parts)
                        ? candidate.content.parts.filter(isObject)
                        : [];
                for (const part of parts) {
                    const signature = str(part.thoughtSignature);
                    const last = content.at(-1);
                    if (isObject(part.functionCall)) {
                        const call = part.functionCall;
                        calls++;
                        content.push({
                            type: "tool_use",
                            id: str(call.id) ?? `call_${nonce}_${calls}`,
                            name: str(call.name) ?? "",
                            input: isObject(call.args) ? call.args : {},
                            ...(signature ? { signature } : {}),
                            origin: id,
                        });
                    } else if (typeof part.text === "string" && part.thought === true) {
                        if (part.text) yield { type: "thinking", delta: part.text };
                        if (last?.type === "thinking" && last.thinking && !last.signature) {
                            last.thinking += part.text;
                            if (signature) last.signature = signature;
                        } else
                            content.push({
                                type: "thinking",
                                thinking: part.text,
                                signature: signature ?? "",
                                origin: id,
                            });
                    } else if (typeof part.text === "string") {
                        if (part.text) yield { type: "text", delta: part.text };
                        if (last?.type === "text") last.text += part.text;
                        else content.push({ type: "text", text: part.text });
                        if (signature)
                            content.push({ type: "thinking", thinking: "", signature, origin: id });
                    } else if (signature)
                        content.push({ type: "thinking", thinking: "", signature, origin: id });
                }
            }
            const usage = usageOf(raw);
            let stop: Stop;
            let category: string | undefined;
            if (blocked && !content.length) {
                stop = "refusal";
                category = blocked.toLowerCase();
            } else if (finish === undefined)
                // Google ends every complete stream with a finish reason; without one the
                // connection was cut and the content may be partial.
                throw new ModelError(id, `${id}'s stream ended without a finish reason`, {
                    retryable: true,
                });
            else if (finish === "STOP") stop = calls ? "tool_use" : "end_turn";
            else if (finish === "MAX_TOKENS" || finish === "CONTINUATION") stop = "max_tokens";
            else if (finish && REFUSALS.has(finish)) {
                stop = "refusal";
                category = finish.toLowerCase();
            } else if (finish === "MISSING_THOUGHT_SIGNATURE")
                throw new ModelError(
                    id,
                    `${id} refused the conversation: a function call in it has no thought signature`,
                );
            else if (finish && RETRY.has(finish))
                throw new ModelError(id, `${id} stopped with "${finish}"`, { retryable: true });
            else throw unknownStop(id, finish);
            yield {
                type: "done",
                stop,
                content,
                usage,
                cost: priced.cost(usage),
                ...(category ? { refusal: { category } } : {}),
            };
        },
    };
}
