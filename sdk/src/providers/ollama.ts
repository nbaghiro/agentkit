import { compatible } from "./compatible.ts";
import type { Capabilities, Effort, ModelProvider } from "../core/engine.ts";
import type { Fetch } from "./wire.ts";

export type OllamaOptions = {
    // Default OLLAMA_HOST (host:port, as Ollama reads it), else http://127.0.0.1:11434, with /v1.
    baseURL?: string;
    maxTokens?: number;
    effort?: Effort;
    // What the local model can do. Default: tools and structured output.
    capabilities?: Partial<Capabilities>;
    // Fields merged into the request body last.
    body?: Record<string, unknown>;
    fetch?: Fetch;
};

function host() {
    const value = process.env.OLLAMA_HOST?.trim();
    if (!value) return "http://127.0.0.1:11434/v1";
    const url = /^https?:\/\//.test(value) ? value : "http://" + value;
    return url.replace(/\/$/, "") + "/v1";
}

// A local model served by Ollama. Calls cost nothing.
export function ollama(model: string, options: OllamaOptions = {}): ModelProvider {
    return compatible(model, {
        name: "ollama",
        baseURL: options.baseURL ?? host(),
        ...(options.maxTokens ? { maxTokens: options.maxTokens } : {}),
        ...(options.effort ? { effort: options.effort } : {}),
        ...(options.capabilities ? { capabilities: options.capabilities } : {}),
        ...(options.body ? { body: options.body } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
        // Ollama's /v1 doesn't take tool_choice. Its thinking field isn't documented for /v1,
        // so both names are read.
        quirks: { toolChoiceNone: false },
        free: true,
    });
}
