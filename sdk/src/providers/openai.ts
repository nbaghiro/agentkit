import type { Pricing } from "../models/catalog.ts";
import type { Effort, ModelProvider } from "../core/engine.ts";
import { responses } from "./responses.ts";
import type { Fetch } from "./wire.ts";

// Fields of a Responses request that agentkit doesn't set itself, merged into the body last.
// Costs assume the default service tier, so `service_tier` isn't offered.
export type OpenAIBody = {
    safety_identifier?: string;
    metadata?: Record<string, string>;
    parallel_tool_calls?: boolean;
    max_tool_calls?: number;
    truncation?: "auto" | "disabled";
    prompt_cache_retention?: "in_memory" | "24h";
    prompt_cache_options?: { mode: "implicit" | "explicit"; ttl?: "30m" | "12h" };
    top_logprobs?: number;
    user?: string;
};
export type OpenAIOptions = {
    // Default OPENAI_API_KEY.
    apiKey?: string;
    // Default https://api.openai.com/v1. Azure OpenAI's v1 endpoint works here too.
    baseURL?: string;
    // Default: the model's own limit.
    maxTokens?: number;
    effort?: Effort;
    // "summarized" streams reasoning summaries.
    thinking?: "summarized" | "omitted";
    // Send a cache key per thread, so calls reach a warm cache. Default true.
    cache?: boolean;
    rates?: Pricing;
    body?: OpenAIBody;
    fetch?: Fetch;
};

export function openai(model: string, options: OpenAIOptions = {}): ModelProvider {
    return responses({
        id: "openai:" + model,
        model,
        baseURL: options.baseURL ?? "https://api.openai.com/v1",
        apiKey: options.apiKey ?? process.env.OPENAI_API_KEY,
        maxTokens: options.maxTokens,
        effort: options.effort,
        thinking: options.thinking,
        cache: options.cache ?? true,
        rates: options.rates,
        body: options.body,
        fetch: options.fetch ?? fetch,
    });
}
