import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { agent, catalog, createRuntime, ModelError, tool } from "../../../sdk/src/runtime.ts";
import { scriptedModel } from "../../../sdk/src/testing.ts";
import { retirement } from "../../../sdk/src/models/catalog.ts";
import { fixtures } from "../providers/test-support.ts";

const scope = { workspace: "w", user: "maya" };
const base = { name: "assistant", instructions: "Help." };
const logger = () => {
    const warnings: [Record<string, unknown>, string][] = [];
    return {
        warnings,
        logger: {
            warn: (d: Record<string, unknown>, m: string) => warnings.push([d, m]),
            error() {},
        },
    };
};
afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

describe("model ids", () => {
    it("runs an agent named by id with the key from the environment", async () => {
        vi.stubEnv("OPENAI_API_KEY", "env-key");
        const served = fixtures("openai")("text");
        vi.stubGlobal("fetch", served.fetch);
        const a = agent({ ...base, model: "openai:gpt-6.1-terra" });
        const r = createRuntime({ agents: [a], scope }).run(a, "Where is order 42?");
        expect(await r.result).toMatchObject({
            status: "done",
            text: "Order 42 shipped on Monday.",
            usage: { input: 70, output: 40, cacheRead: 20, cacheWrite: 30, reasoning: 12 },
        });
        expect(served.headers[0]).toMatchObject({ authorization: "Bearer env-key" });
        expect(JSON.parse(served.bodies[0]!)).toMatchObject({
            prompt_cache_key: expect.stringMatching(/^[0-9a-f]{32}$/),
        });
    });
    it("takes a key per workspace from modelKeys and keeps one provider per key", async () => {
        const served = fixtures("openai")("text");
        vi.stubGlobal("fetch", served.fetch);
        const asked: string[] = [];
        const a = agent({ ...base, model: "fast" });
        const runtime = createRuntime({
            agents: [a],
            models: { fast: "openai:gpt-6-luna" },
            modelKeys: (provider, s) => {
                asked.push(provider + "/" + s.workspace);
                return s.workspace === "acme" ? "acme-key" : undefined;
            },
        });
        for (const workspace of ["acme", "acme", "other"]) {
            const result = await runtime.for({ workspace, user: "maya" }).run(a, "Hi").result;
            if (workspace === "other")
                expect(result).toMatchObject({
                    status: "failed",
                    code: "model_error",
                    error: expect.stringContaining("No key for openai"),
                });
        }
        expect(asked).toEqual(["openai/acme", "openai/acme", "openai/other"]);
        expect(served.headers.map((h) => h.authorization)).toEqual([
            "Bearer acme-key",
            "Bearer acme-key",
        ]);
    });
    it("fails a call when modelKeys says a workspace has no key, rather than use the environment", async () => {
        vi.stubEnv("OPENAI_API_KEY", "env-key");
        const served = fixtures("openai")("text");
        vi.stubGlobal("fetch", served.fetch);
        const a = agent({ ...base, model: "openai:gpt-6.1-terra" });
        const runtime = createRuntime({
            agents: [a],
            modelKeys: (_provider, s) => (s.workspace === "byok" ? null : undefined),
        });
        expect(
            await runtime.for({ workspace: "byok", user: "maya" }).run(a, "Hi").result,
        ).toMatchObject({ status: "failed", error: expect.stringContaining("No key for openai") });
        expect(served.headers).toEqual([]);
        // undefined still falls back to the environment's key.
        await runtime.for({ workspace: "host", user: "maya" }).run(a, "Hi").result;
        expect(served.headers[0]).toMatchObject({ authorization: "Bearer env-key" });
    });
    it("checks ids, roles and keys at startup", () => {
        vi.stubEnv("OPENAI_API_KEY", "");
        const make = (model: string, extra = {}) =>
            createRuntime({ agents: [agent({ ...base, model })], ...extra });
        expect(() => make("openai:gpt-6.1-terra")).toThrow(
            "No key for openai:gpt-6.1-terra: set OPENAI_API_KEY, or pass createRuntime({ modelKeys })",
        );
        expect(() => make("openai:gpt-6.1-terra", { modelKeys: () => "k" })).not.toThrow();
        expect(() => make("nope:model")).toThrow("Unknown model \"nope:model\"");
        expect(() => make("openai:gpt-unknown", { modelKeys: () => "k" })).toThrow(
            "openai:gpt-unknown isn't in the model catalog: pass openai(\"gpt-unknown\", { rates })",
        );
        expect(() => make("ollama:llama3.3:70b")).not.toThrow();
        expect(() => make("x", { models: { "bad role": scriptedModel([]) } })).toThrow(
            "Model role",
        );
        expect(() => make("x", { models: { x: "smart" } })).toThrow("names \"smart\"");
    });
    it("lists the anthropic models a key covers", async () => {
        vi.stubEnv("ANTHROPIC_API_KEY", "a-key");
        const a = agent({ ...base, model: "anthropic:claude-haiku-5-5" });
        const runtime = createRuntime({ agents: [a] });
        expect(
            (await runtime.workspace("w").models.list({ provider: "anthropic" })).map((m) => m.id),
        ).toContain("anthropic:claude-haiku-5-5");
    });
});

describe("fallback on model errors", () => {
    it("moves to the next model when the context is full, and ends as a limit when none is left", async () => {
        const full = new ModelError("first", "first returned 400 context_length_exceeded", {
            status: 400,
            code: "context_window",
        });
        const first = scriptedModel([full], undefined, { id: "first" });
        const second = scriptedModel(["Fits."], undefined, { id: "second" });
        const a = agent({ ...base, model: [first, second] });
        const c = createRuntime({ agents: [a], scope });
        const r = c.run(a, "go");
        expect(await r.result).toMatchObject({ status: "done", text: "Fits." });
        expect(first.requests).toHaveLength(1);
        expect(await c.runs.events(r.id)).toContainEqual(
            expect.objectContaining({ type: "error", code: "context_window", willRetry: true }),
        );
        const alone = agent({ ...base, name: "alone", model: scriptedModel([full]) });
        expect(
            await createRuntime({ agents: [alone], scope }).run(alone, "go").result,
        ).toMatchObject({
            status: "limit",
            code: "context_window",
        });
        const refused = new ModelError("m", "m returned 400 content_filter", {
            code: "model_refused",
        });
        const once = agent({ ...base, name: "once", model: scriptedModel([refused]) });
        expect(await createRuntime({ agents: [once], scope }).run(once, "go").result).toMatchObject(
            {
                status: "failed",
                code: "model_refused",
            },
        );
    });
    it("waits as long as a rate limit asks before trying again, up to a cap", async () => {
        const limited = new ModelError("m", "m returned 429", {
            status: 429,
            retryable: true,
            retryAfter: 1_500,
        });
        const model = scriptedModel([limited, "Done."]);
        const a = agent({ ...base, model });
        const began = Date.now();
        const result = await createRuntime({ agents: [a], scope }).run(a, "go").result;
        expect(result).toMatchObject({ status: "done", text: "Done." });
        expect(Date.now() - began).toBeGreaterThanOrEqual(1_400);
    });
    it("rejects a cost that isn't a number of dollars", async () => {
        const model = scriptedModel(["Hi"], undefined, { price: () => NaN });
        const a = agent({ ...base, model });
        expect(await createRuntime({ agents: [a], scope }).run(a, "go").result).toMatchObject({
            status: "failed",
            error: expect.stringContaining("reported a cost of NaN"),
        });
    });
});

describe("capability checks", () => {
    const lookup = tool({
        name: "lookup",
        description: "Look up",
        effect: "read",
        input: z.object({ id: z.string() }),
        async run() {
            return "ok";
        },
    });
    it("refuses an agent with tools on a model that can't call them", () => {
        const model = scriptedModel([], undefined, { capabilities: { tools: false } });
        expect(() =>
            createRuntime({ agents: [agent({ ...base, model, tools: [lookup] })] }),
        ).toThrow("Agent \"assistant\" uses tools, which scripted can't call");
        expect(() => createRuntime({ agents: [agent({ ...base, model })] })).not.toThrow();
    });
    it("rounds effort down to what each model takes and warns once", async () => {
        const { logger: log, warnings } = logger();
        const model = scriptedModel(["a", "b"], undefined, {
            capabilities: { effort: ["low", "medium", "high"] },
        });
        const a = agent({ ...base, model, effort: "max" });
        const c = createRuntime({ agents: [a], scope, logger: log });
        await c.run(a, "one").result;
        await c.run(a, "two").result;
        expect(model.requests.map((r) => r.effort)).toEqual(["high", "high"]);
        expect(warnings).toEqual([
            [
                { agent: "assistant", model: "scripted", effort: "max", used: "high" },
                "Effort isn't supported by the model; rounded",
            ],
        ]);
        const none = scriptedModel(["a"], undefined, { capabilities: { effort: [] } });
        const quiet = agent({ ...base, name: "quiet", model: none, effort: "low" });
        await createRuntime({ agents: [quiet], scope }).run(quiet, "x").result;
        expect(none.requests[0]).not.toHaveProperty("effort");
    });
    it("sends the schema as structured output only to models that enforce it", async () => {
        const output = z.object({ ok: z.boolean() });
        const plain = scriptedModel(["{\"ok\":true}"]);
        const enforced = scriptedModel(["{\"ok\":true}"], undefined, {
            capabilities: { output: true },
        });
        for (const model of [plain, enforced]) {
            const a = agent({ ...base, model, output });
            await createRuntime({ agents: [a], scope }).run(a, "go").result;
        }
        expect(plain.requests[0]).not.toHaveProperty("output");
        expect(plain.requests[0]?.system).toContain("JSON Schema");
        expect(enforced.requests[0]?.output).toMatchObject({ type: "object" });
    });
    it("warns about a model that retires soon and refuses one already retired", () => {
        const now = Date.parse("2030-01-01");
        expect(retirement({ status: "current", retires: "2030-01-20" }, now)).toBe("soon");
        expect(retirement({ status: "current", retires: "2029-12-31" }, now)).toBe("retired");
        expect(retirement({ status: "deprecated" }, now)).toBe("soon");
        expect(retirement({ status: "current", retires: "2030-06-01" }, now)).toBeUndefined();
        expect(catalog.models.filter((m) => retirement(m) === "retired")).toEqual([]);
    });
});

describe("models.list", () => {
    it("lists catalog models with whether a key resolves and which roles use them", async () => {
        vi.stubEnv("OPENAI_API_KEY", "");
        vi.stubEnv("GEMINI_API_KEY", "");
        vi.stubEnv("GOOGLE_API_KEY", "");
        vi.stubEnv("XAI_API_KEY", "x");
        const runtime = createRuntime({
            models: { smart: "openai:gpt-6.1-terra", fast: "xai:grok-4.3" },
            modelKeys: (provider, s) =>
                provider === "openai" && s.workspace === "acme" ? "k" : undefined,
        });
        const acme = await runtime.for({ workspace: "acme", user: "maya" }).models.list();
        const terra = acme.find((m) => m.id === "openai:gpt-6.1-terra");
        expect(terra).toMatchObject({
            available: true,
            roles: ["smart"],
            capabilities: { tools: true },
        });
        expect(acme.find((m) => m.id === "xai:grok-4.3")).toMatchObject({
            available: true,
            roles: ["fast"],
        });
        expect(acme.find((m) => m.provider === "google")?.available).toBe(false);
        const other = await runtime.workspace("other").models.list({ provider: "openai" });
        expect(other.every((m) => m.provider === "openai" && !m.available)).toBe(true);
        const prices = other.map((m) => m.rates.input);
        expect(prices).toEqual([...prices].sort((x, y) => x - y));
        const audio = await runtime.workspace("other").models.list({ capability: "audio" });
        expect(audio.map((m) => m.id)).toContain("openai:gpt-6.3-astra");
        await expect(
            runtime.workspace("other").models.list({ kind: "x" } as never),
        ).rejects.toThrow();
    });
});
