import type { Pricing } from "../models/catalog.ts";
import { compatible } from "./compatible.ts";
import type { Effort, ModelProvider } from "../core/engine.ts";
import type { Fetch } from "./wire.ts";

// Fields of an OpenRouter request that agentkit doesn't set itself, merged into the body last.
export type OpenRouterBody = {
    provider?: Record<string, unknown>;
    models?: string[];
    transforms?: string[];
    plugins?: Record<string, unknown>[];
    user?: string;
    temperature?: number;
    top_p?: number;
};
export type OpenRouterOptions = {
    // Default OPENROUTER_API_KEY.
    apiKey?: string;
    // Default https://openrouter.ai/api/v1.
    baseURL?: string;
    maxTokens?: number;
    effort?: Effort;
    // Cache marks for Anthropic models, which need them. Default true.
    cache?: boolean;
    // Only used when OpenRouter doesn't report a call's cost.
    rates?: Pricing;
    body?: OpenRouterBody;
    fetch?: Fetch;
};

// A model through OpenRouter, by its slug: openrouter("anthropic/claude-sonnet-5-6"). Calls are
// priced with the cost OpenRouter reports.
export function openrouter(model: string, options: OpenRouterOptions = {}): ModelProvider {
    const cache = options.cache ?? true;
    const apiKey = options.apiKey ?? process.env.OPENROUTER_API_KEY;
    return compatible(model, {
        name: "openrouter",
        baseURL: options.baseURL ?? "https://openrouter.ai/api/v1",
        ...(apiKey ? { apiKey } : {}),
        ...(options.maxTokens ? { maxTokens: options.maxTokens } : {}),
        ...(options.effort ? { effort: options.effort } : {}),
        ...(options.rates ? { rates: options.rates } : {}),
        ...(options.body ? { body: options.body } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
        quirks: {
            reasoning: "reasoning_details",
            replayReasoning: "always",
            effortField: "reasoning.effort",
            // Usage, cost included, is always in the last chunk.
            usageInStream: false,
        },
        billed: true,
        // Anthropic models cache only what is marked; OpenRouter's top-level mark caches the
        // conversation so far.
        ...(cache && model.startsWith("anthropic/")
            ? {
                  mark: (body: Record<string, unknown>) => {
                      body.cache_control = { type: "ephemeral" };
                  },
              }
            : {}),
    });
}
