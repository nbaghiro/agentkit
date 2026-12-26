import type { Pricing } from "../models/catalog.ts";
import type { Effort, ModelProvider } from "../core/engine.ts";
import { responses } from "./responses.ts";
import type { Fetch } from "./wire.ts";

// Fields of an xAI Responses request that agentkit doesn't set itself, merged into the body last.
export type XaiBody = {
    parallel_tool_calls?: boolean;
    max_tool_calls?: number;
    metadata?: Record<string, string>;
    user?: string;
};
export type XaiOptions = {
    // Default XAI_API_KEY.
    apiKey?: string;
    // Default https://api.grok.com/v1.
    baseURL?: string;
    maxTokens?: number;
    effort?: Effort;
    // Send a cache key per thread, so calls reach a warm cache. Default true.
    cache?: boolean;
    rates?: Pricing;
    body?: XaiBody;
    fetch?: Fetch;
};

export function xai(model: string, options: XaiOptions = {}): ModelProvider {
    return responses({
        id: "xai:" + model,
        model,
        baseURL: options.baseURL ?? "https://api.grok.com/v1",
        apiKey: options.apiKey ?? process.env.XAI_API_KEY,
        maxTokens: options.maxTokens,
        effort: options.effort,
        thinking: undefined,
        cache: options.cache ?? true,
        rates: options.rates,
        body: options.body,
        fetch: options.fetch ?? fetch,
        // xAI reports the billed cost in ticks of 1e-10 dollars, which is used when present.
        billed: (usage) =>
            typeof usage.cost_in_usd_ticks === "number" && Number.isFinite(usage.cost_in_usd_ticks)
                ? usage.cost_in_usd_ticks / 1e10
                : undefined,
    });
}
