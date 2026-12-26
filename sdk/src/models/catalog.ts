import type { Capabilities, Effort, Usage } from "../core/engine.ts";
import { AgentkitError } from "../core/errors.ts";

// Dollars per million tokens. A missing cache rate is charged at the input rate.
export type Rates = { input: number; output: number; cacheRead?: number; cacheWrite?: number };
// `above` is a higher rate for the whole call once its prompt passes `tokens`.
export type Pricing = Rates & { above?: { tokens: number; rates: Rates } };

export interface CatalogModel {
    // "openai:gpt-6.1-terra", the string an agent's `model` takes.
    id: string;
    provider: string;
    model: string;
    name: string;
    capabilities: Capabilities;
    // The level the provider uses when none is sent.
    defaultEffort?: Effort;
    rates: Pricing;
    // Rates that replace `rates` from an ISO date, for a price change announced ahead.
    scheduled?: { from: string; rates: Pricing };
    status: "current" | "older" | "deprecated";
    // ISO date the provider stops serving the model.
    retires?: string;
    // ISO date the entry was last checked against `source`.
    checked: string;
    source: string;
}

export function costOf(usage: Usage, pricing: Pricing): number {
    const read = usage.cacheRead ?? 0;
    const write = usage.cacheWrite ?? 0;
    const prompt = usage.input + read + write;
    const r = pricing.above && prompt > pricing.above.tokens ? pricing.above.rates : pricing;
    return (
        (usage.input * r.input +
            usage.output * r.output +
            read * (r.cacheRead ?? r.input) +
            write * (r.cacheWrite ?? r.input)) /
        1e6
    );
}

// The rates that apply to a call made at `at`.
export function ratesAt(entry: Pick<CatalogModel, "rates" | "scheduled">, at = new Date()) {
    const next = entry.scheduled;
    return next && at.getTime() >= Date.parse(next.from) ? next.rates : entry.rates;
}

const DAY = 86_400_000;
// Whether a model has retired by `now`, retires within 30 days or is deprecated.
export function retirement(
    entry: Pick<CatalogModel, "status" | "retires">,
    now = Date.now(),
): "retired" | "soon" | undefined {
    const retires = entry.retires ? Date.parse(entry.retires) : NaN;
    if (retires <= now) return "retired";
    if (entry.status === "deprecated" || retires - now < 30 * DAY) return "soon";
    return undefined;
}

// Checks rates passed to a factory, so a typo can't make every call free.
export function checkRates(id: string, pricing: Pricing) {
    const fine = (r: Rates) =>
        [r.input, r.output, r.cacheRead ?? 0, r.cacheWrite ?? 0].every(
            (n) => typeof n === "number" && Number.isFinite(n) && n >= 0,
        );
    const above = pricing.above;
    if (
        !fine(pricing) ||
        (above && (!fine(above.rates) || !Number.isFinite(above.tokens) || above.tokens < 0))
    )
        throw new AgentkitError("invalid_config", `Invalid rates for ${id}`);
}

const ALL_EFFORT: Effort[] = ["low", "medium", "high", "xhigh", "max"];

type Entry = Omit<CatalogModel, "id" | "provider" | "model" | "capabilities"> & {
    capabilities?: Partial<Capabilities>;
};
const base: Capabilities = {
    tools: true,
    output: true,
    input: ["text", "image"],
    effort: ALL_EFFORT,
    thinking: "optional",
    context: 1_000_000,
    maxOutput: 128_000,
};
function group(
    provider: string,
    shared: Partial<Capabilities>,
    entries: Record<string, Entry>,
): CatalogModel[] {
    return Object.entries(entries).map(([model, { capabilities, ...entry }]) => ({
        id: provider + ":" + model,
        provider,
        model,
        ...entry,
        capabilities: { ...base, ...shared, ...capabilities },
    }));
}

// Checked against each provider's own pages on 2026-12-21. Fields the pages didn't state are
// marked "unverified" beside them.
const CHECKED = "2026-12-21";
const ANTHROPIC = "https://platform.claude.com/docs/en/about-claude/pricing";
const OPENAI = "https://developers.openai.com/api/docs/pricing";
const GOOGLE = "https://aistudio.google.com/docs/pricing";
const XAI = "https://docs.grok.com/docs/models";
// xAI's higher rate applies once a prompt reaches 200K tokens, and `above` starts past `tokens`.
const XAI_LONG = 199_999;
// From 12 January 2027 Google charges cache writes on Gemini 4 at 1.25 times the input rate.
// Its usage doesn't report written tokens yet, so the rate applies once an adapter reads them.
const GEMINI_WRITES = "2027-01-12";
function geminiRates(input: number, output: number, cacheRead: number) {
    const rates = { input, output, cacheRead };
    return {
        rates,
        scheduled: { from: GEMINI_WRITES, rates: { ...rates, cacheWrite: input * 1.25 } },
    };
}

// OpenAI charges a whole call at a higher rate once its input passes 272K tokens: input and
// cache rates double, output is 1.5 times.
function openaiRates(input: number, cacheRead: number, cacheWrite: number, output: number) {
    return {
        input,
        output,
        cacheRead,
        cacheWrite,
        above: {
            tokens: 272_000,
            rates: {
                input: input * 2,
                output: output * 1.5,
                cacheRead: cacheRead * 2,
                cacheWrite: cacheWrite * 2,
            },
        },
    };
}
const current = { status: "current" as const, checked: CHECKED };
const older = { status: "older" as const, checked: CHECKED };

const models: CatalogModel[] = [
    ...group(
        "anthropic",
        // PDF input is listed for every current model on the PDF support page.
        { input: ["text", "image", "pdf"], context: 1_000_000, maxOutput: 128_000 },
        {
            // Cache writes are priced at the 5 minute rate, the only one the adapter asks for.
            "claude-fable-5-2": {
                name: "Claude Fable 5.2",
                capabilities: { thinking: "always" },
                defaultEffort: "high",
                rates: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
                ...current,
                source: ANTHROPIC,
            },
            "claude-opus-5-6": {
                name: "Claude Opus 5.6",
                capabilities: { thinking: "always" },
                defaultEffort: "medium",
                rates: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
                ...current,
                source: ANTHROPIC,
            },
            "claude-sonnet-5-6": {
                name: "Claude Sonnet 5.6",
                capabilities: { thinking: "always" },
                defaultEffort: "medium",
                rates: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
                ...current,
                source: ANTHROPIC,
            },
            "claude-haiku-5-5": {
                name: "Claude Haiku 5.5",
                defaultEffort: "medium",
                rates: {
                    input: 0.1,
                    output: 0.5,
                    cacheRead: 0.01,
                    cacheWrite: 0.125,
                    above: {
                        tokens: 100_000,
                        rates: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
                    },
                },
                ...current,
                source: ANTHROPIC,
            },
            "claude-opus-5-5": {
                name: "Claude Opus 5.5",
                capabilities: { thinking: "always" },
                defaultEffort: "medium",
                rates: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
                ...older,
                source: ANTHROPIC,
            },
            // Turning thinking off is refused; "between_tools" is the lightest setting.
            "claude-sonnet-5-5": {
                name: "Claude Sonnet 5.5",
                capabilities: { thinking: "always" },
                defaultEffort: "high",
                rates: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
                ...older,
                source: ANTHROPIC,
            },
            "claude-sonnet-5": {
                name: "Claude Sonnet 5",
                defaultEffort: "high",
                rates: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
                ...older,
                source: ANTHROPIC,
            },
        },
    ),
    ...group(
        "openai",
        // PDF input isn't listed per model; the PDF guide needs an image-capable model
        // (unverified per model, so left out).
        { context: 1_050_000, maxOutput: 128_000 },
        {
            // Cache writes are priced at the 30 minute rate.
            "gpt-6.3-astra": {
                name: "GPT-6.3 Astra",
                capabilities: { input: ["text", "image", "audio"] },
                rates: openaiRates(8, 0.4, 10, 40),
                ...current,
                source: OPENAI,
            },
            "gpt-6.2-sol": {
                name: "GPT-6.2 Sol",
                defaultEffort: "medium",
                rates: openaiRates(2, 0.1, 2.5, 10),
                ...current,
                source: OPENAI,
            },
            "gpt-6.1-terra": {
                name: "GPT-6.1 Terra",
                defaultEffort: "medium",
                rates: openaiRates(1, 0.05, 1.25, 5),
                ...current,
                source: OPENAI,
            },
            "gpt-6-luna": {
                name: "GPT-6 Luna",
                defaultEffort: "medium",
                rates: openaiRates(0.1, 0.01, 0.125, 0.5),
                ...current,
                source: OPENAI,
            },
            "gpt-5.6-sol": {
                name: "GPT-5.6 Sol",
                defaultEffort: "medium",
                rates: openaiRates(5, 0.5, 6.25, 30),
                ...older,
                source: OPENAI,
            },
            "gpt-5.6-terra": {
                name: "GPT-5.6 Terra",
                defaultEffort: "medium",
                rates: openaiRates(2, 0.2, 2.5, 12),
                ...older,
                source: OPENAI,
            },
            "gpt-5.6-luna": {
                name: "GPT-5.6 Luna",
                defaultEffort: "medium",
                rates: openaiRates(0.2, 0.02, 0.25, 1.2),
                ...older,
                source: OPENAI,
            },
        },
    ),
    ...group(
        "google",
        // Gemini 4 can't turn thinking off. Max output is the default per request.
        {
            input: ["text", "image", "pdf", "audio"],
            context: 1_048_576,
            maxOutput: 65_536,
            thinking: "always",
        },
        {
            "gemini-4-carbon": {
                name: "Gemini 4 Carbon",
                capabilities: { effort: ["low", "medium", "high"] },
                defaultEffort: "medium",
                ...geminiRates(4, 20, 0.2),
                ...current,
                source: GOOGLE,
            },
            "gemini-4-neon": {
                name: "Gemini 4 Neon",
                capabilities: { effort: ["low", "medium", "high", "xhigh"] },
                defaultEffort: "high",
                ...geminiRates(3, 15, 0.15),
                ...current,
                source: GOOGLE,
            },
            "gemini-4-hydrogen": {
                name: "Gemini 4 Hydrogen",
                capabilities: { effort: ["low", "medium", "high", "xhigh"] },
                defaultEffort: "high",
                ...geminiRates(1.5, 7.5, 0.075),
                ...current,
                source: GOOGLE,
            },
            // Also takes "minimal", which agentkit's effort levels don't name.
            "gemini-helium": {
                name: "Gemini Helium",
                capabilities: { effort: ["low", "medium", "high", "xhigh"] },
                defaultEffort: "high",
                ...geminiRates(1.5, 7.5, 0.075),
                ...current,
                source: GOOGLE,
            },
            "gemini-3.8-flash": {
                name: "Gemini 3.8 Flash",
                capabilities: { effort: ["low", "medium", "high"] },
                defaultEffort: "medium",
                rates: { input: 0.75, output: 3.75, cacheRead: 0.075 },
                scheduled: {
                    from: "2027-01-01",
                    rates: { input: 1.5, output: 7.5, cacheRead: 0.15 },
                },
                ...current,
                source: GOOGLE,
            },
            // Defaults to "minimal", below agentkit's lowest level.
            "gemini-3.5-flash-lite": {
                name: "Gemini 3.5 Flash-Lite",
                capabilities: { effort: ["low", "medium", "high"] },
                rates: { input: 0.3, output: 2.5, cacheRead: 0.03 },
                ...current,
                source: GOOGLE,
            },
        },
    ),
    ...group(
        "xai",
        // Max output isn't stated for either model (unverified).
        { thinking: "optional", output: true },
        {
            "grok-4.7": {
                name: "Grok 4.7",
                capabilities: {
                    context: 500_000,
                    effort: ["low", "medium", "high", "xhigh"],
                    thinking: "always",
                },
                defaultEffort: "high",
                rates: {
                    input: 2,
                    output: 6,
                    cacheRead: 0.5,
                    above: { tokens: XAI_LONG, rates: { input: 4, output: 12, cacheRead: 1 } },
                },
                ...current,
                source: XAI,
            },
            // The reasoning guide gives Grok 4.3 low and medium: high starts at Grok 4.5 and
            // xhigh at 4.6, although the model page lists more.
            "grok-4.3": {
                name: "Grok 4.3",
                capabilities: { effort: ["low", "medium"] },
                defaultEffort: "low",
                rates: {
                    input: 1.25,
                    output: 2.5,
                    cacheRead: 0.2,
                    above: { tokens: XAI_LONG, rates: { input: 2.5, output: 5, cacheRead: 0.4 } },
                },
                ...current,
                source: XAI,
            },
        },
    ),
];

const byId = new Map(models.map((m) => [m.id, m]));
export const catalog: {
    readonly models: readonly CatalogModel[];
    get(id: string): CatalogModel | undefined;
} = Object.freeze({
    models: Object.freeze(models.map((m) => Object.freeze(m))),
    get: (id: string) => byId.get(id),
});
