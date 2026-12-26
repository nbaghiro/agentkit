import { createHash } from "node:crypto";
import { catalog, type CatalogModel } from "./catalog.ts";
import type { ModelChunk, ModelProvider, ModelRequest, Scope } from "../core/engine.ts";
import { AgentkitError, ModelError } from "../core/errors.ts";

// Model id strings, "provider:model", resolved to the provider's adapter on first use. Not
// exported from the package; the runtime uses it.

// Where a model's key comes from for a scope. A string is the key; undefined falls back to the
// environment's key; null means this scope has no key, and the call fails rather than use the
// environment's.
export type ModelKeys = (
    provider: string,
    scope: Scope,
) => string | null | undefined | Promise<string | null | undefined>;

type Maker = (model: string, apiKey: string | undefined) => Promise<ModelProvider>;
type Source = {
    // Environment variables read in order; none for a provider that takes no key.
    env: string[];
    // Takes models the catalog doesn't list.
    open: boolean;
    make: Maker;
};
const key = (apiKey: string | undefined) => (apiKey ? { apiKey } : {});
const SOURCES: Record<string, Source> = {
    anthropic: {
        env: ["ANTHROPIC_API_KEY"],
        open: false,
        make: async (model, apiKey) =>
            (await import("../providers/anthropic.ts")).anthropic(model, key(apiKey)),
    },
    openai: {
        env: ["OPENAI_API_KEY"],
        open: false,
        make: async (model, apiKey) =>
            (await import("../providers/openai.ts")).openai(model, key(apiKey)),
    },
    google: {
        env: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
        open: false,
        make: async (model, apiKey) =>
            (await import("../providers/google.ts")).google(model, key(apiKey)),
    },
    xai: {
        env: ["XAI_API_KEY"],
        open: false,
        make: async (model, apiKey) =>
            (await import("../providers/xai.ts")).xai(model, key(apiKey)),
    },
    openrouter: {
        env: ["OPENROUTER_API_KEY"],
        open: true,
        make: async (model, apiKey) =>
            (await import("../providers/openrouter.ts")).openrouter(model, key(apiKey)),
    },
    ollama: {
        env: [],
        open: true,
        make: async (model) => (await import("../providers/ollama.ts")).ollama(model),
    },
};
export const PROVIDERS = Object.keys(SOURCES);

export function parseModelId(id: string): { provider: string; model: string } | undefined {
    const at = id.indexOf(":");
    if (at <= 0 || at === id.length - 1) return undefined;
    return { provider: id.slice(0, at), model: id.slice(at + 1) };
}

export function envKey(provider: string): string | undefined {
    const source = Object.hasOwn(SOURCES, provider) ? SOURCES[provider] : undefined;
    for (const name of source?.env ?? []) {
        const value = process.env[name];
        if (value) return value;
    }
    return undefined;
}

export function needsKey(provider: string): boolean {
    return (Object.hasOwn(SOURCES, provider) ? SOURCES[provider]?.env.length : 0) !== 0;
}

// Whether a key resolves for this scope, from `modelKeys` or the environment.
export async function keyFor(
    provider: string,
    scope: Scope | undefined,
    keys: ModelKeys | undefined,
): Promise<string | undefined> {
    const given = scope && keys ? await keys(provider, scope) : undefined;
    if (given === null) return undefined;
    return given || envKey(provider);
}

// A model named by its id string. It acts as a provider, and `connect` gives the provider for a
// scope, made with that scope's key.
export interface NamedModel extends ModelProvider {
    readonly entry: CatalogModel | undefined;
    connect(scope: Scope | undefined): Promise<ModelProvider>;
}
const NAMED = new WeakSet<object>();
export const isNamed = (provider: ModelProvider): provider is NamedModel => NAMED.has(provider);

// Providers made per key are kept, at most this many per model.
const KEPT = 100;

// Checks an id string as startup does, and returns the model it names.
export function named(id: string, keys: ModelKeys | undefined): NamedModel {
    const parsed = parseModelId(id);
    const source =
        parsed && Object.hasOwn(SOURCES, parsed.provider) ? SOURCES[parsed.provider] : undefined;
    if (!parsed || !source)
        throw new AgentkitError(
            "invalid_config",
            `Unknown model ${JSON.stringify(id)}: use "provider:model" with one of ${PROVIDERS.join(", ")}`,
        );
    const { provider, model } = parsed;
    const entry = catalog.get(id);
    if (!entry && !source.open)
        throw new AgentkitError(
            "invalid_config",
            `${id} isn't in the model catalog: pass ${provider}("${model}", { rates }) instead of the string`,
        );
    if (!keys && needsKey(provider) && !envKey(provider))
        throw new AgentkitError(
            "invalid_config",
            `No key for ${id}: set ${source.env.join(" or ")}, or pass createRuntime({ modelKeys })`,
        );
    const made = new Map<string, Promise<ModelProvider>>();
    const connect = async (scope: Scope | undefined): Promise<ModelProvider> => {
        let apiKey: string | undefined;
        try {
            apiKey = await keyFor(provider, scope, keys);
        } catch (error) {
            throw new ModelError(id, `modelKeys failed for ${provider}`, { cause: error });
        }
        if (!apiKey && needsKey(provider)) throw new ModelError(id, `No key for ${provider}`);
        const slot = apiKey ? createHash("sha256").update(apiKey).digest("hex") : "";
        let provided = made.get(slot);
        if (!provided) {
            provided = source.make(model, apiKey).catch((error: unknown) => {
                made.delete(slot);
                const missing =
                    error instanceof Error &&
                    "code" in error &&
                    (error.code === "ERR_MODULE_NOT_FOUND" || error.code === "MODULE_NOT_FOUND") &&
                    provider === "anthropic";
                throw missing
                    ? new ModelError(id, `Install @anthropic-ai/sdk to use ${id}`, { cause: error })
                    : error;
            });
            if (made.size >= KEPT) made.delete(made.keys().next().value ?? "");
            made.set(slot, provided);
        }
        return provided;
    };
    const result: NamedModel = {
        id,
        entry,
        ...(entry ? { capabilities: entry.capabilities } : {}),
        connect,
        async *stream(request: ModelRequest, signal: AbortSignal): AsyncGenerator<ModelChunk> {
            yield* (await connect(undefined)).stream(request, signal);
        },
    };
    NAMED.add(result);
    return result;
}
