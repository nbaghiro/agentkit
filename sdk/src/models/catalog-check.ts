import type { CatalogModel, Rates } from "./catalog.ts";

// Compares the catalog with models.dev and OpenRouter's model list and describes each
// difference for a person to check against the provider's own page. Nothing is written.

// models.dev: { [provider]: { models: { [id]: { cost, limit } } } }, prices per million tokens.
type ModelsDev = Record<
    string,
    {
        models?: Record<
            string,
            {
                cost?: {
                    input?: number;
                    output?: number;
                    cache_read?: number;
                    cache_write?: number;
                };
                limit?: { context?: number; output?: number };
            }
        >;
    }
>;
// OpenRouter: { data: [{ id, pricing, context_length }] }, prices per token as strings.
type OpenRouter = {
    data?: {
        id: string;
        context_length?: number;
        pricing?: {
            prompt?: string;
            completion?: string;
            input_cache_read?: string;
            input_cache_write?: string;
        };
    }[];
};

const ROUTER_VENDOR: Record<string, string> = {
    anthropic: "anthropic",
    openai: "openai",
    google: "google",
    xai: "x-ai",
};
const FIELDS: [keyof Rates, string][] = [
    ["input", "input"],
    ["output", "output"],
    ["cacheRead", "cache read"],
    ["cacheWrite", "cache write"],
];
const close = (a: number, b: number) => Math.abs(a - b) < 1e-9 * Math.max(1, Math.abs(a));

export function compare(
    models: readonly CatalogModel[],
    dev: ModelsDev | undefined,
    router: OpenRouter | undefined,
): string[] {
    const lines: string[] = [];
    for (const m of models) {
        const upstream = dev?.[m.provider]?.models?.[m.model];
        if (dev && !upstream) lines.push(`${m.id}: not on models.dev`);
        if (upstream) {
            const cost = upstream.cost ?? {};
            const theirs: Record<keyof Rates, number | undefined> = {
                input: cost.input,
                output: cost.output,
                cacheRead: cost.cache_read,
                cacheWrite: cost.cache_write,
            };
            for (const [key, label] of FIELDS) {
                const value = theirs[key];
                const ours = m.rates[key];
                if (value !== undefined && ours !== undefined && !close(value, ours))
                    lines.push(`${m.id}: ${label} ${ours} here, ${value} on models.dev`);
            }
            const limit = upstream.limit ?? {};
            if (limit.context && limit.context !== m.capabilities.context)
                lines.push(
                    `${m.id}: context ${m.capabilities.context} here, ${limit.context} on models.dev`,
                );
            if (limit.output && limit.output !== m.capabilities.maxOutput)
                lines.push(
                    `${m.id}: max output ${m.capabilities.maxOutput} here, ${limit.output} on models.dev`,
                );
        }
        const vendor = ROUTER_VENDOR[m.provider];
        // OpenRouter writes version numbers with dots, as in claude-opus-5.6.
        const slugs = [m.model, m.model.replace(/-(\d+)-(\d+)$/, "-$1.$2")].map(
            (s) => vendor + "/" + s,
        );
        const listed = router?.data?.find((r) => slugs.includes(r.id));
        if (router && vendor && !listed) lines.push(`${m.id}: not on OpenRouter`);
        if (listed?.pricing) {
            const p = listed.pricing;
            const theirs: Record<keyof Rates, number | undefined> = {
                input: p.prompt ? Number(p.prompt) * 1e6 : undefined,
                output: p.completion ? Number(p.completion) * 1e6 : undefined,
                cacheRead: p.input_cache_read ? Number(p.input_cache_read) * 1e6 : undefined,
                cacheWrite: p.input_cache_write ? Number(p.input_cache_write) * 1e6 : undefined,
            };
            for (const [key, label] of FIELDS) {
                const value = theirs[key];
                const ours = m.rates[key];
                if (
                    value !== undefined &&
                    ours !== undefined &&
                    Number.isFinite(value) &&
                    !close(value, ours)
                )
                    lines.push(
                        `${m.id}: ${label} ${ours} here, ${Number(value.toFixed(6))} on OpenRouter`,
                    );
            }
        }
    }
    // Models upstream lists for a provider the catalog covers, which may be new.
    const known = new Set(models.map((m) => m.id));
    for (const provider of new Set(models.map((m) => m.provider)))
        for (const id of Object.keys(dev?.[provider]?.models ?? {}))
            if (!known.has(provider + ":" + id))
                lines.push(`${provider}:${id}: on models.dev, not in the catalog`);
    return lines;
}
