import { describe, expect, it } from "vitest";
import { catalog, costOf, ratesAt, retirement } from "../../../sdk/src/models/catalog.ts";
import { EFFORTS } from "../../../sdk/src/core/engine.ts";

const DAY = 86_400_000;

describe("the model catalog", () => {
    it("was checked against its sources in the last 90 days and lists no retired model", () => {
        // When this fails, run `pnpm catalog:check`, compare each difference with the provider's
        // own pricing page, and update `checked` on the entries you confirmed.
        const stale = catalog.models.filter((m) => Date.now() - Date.parse(m.checked) > 90 * DAY);
        expect(stale.map((m) => `${m.id} checked ${m.checked}`)).toEqual([]);
        expect(catalog.models.filter((m) => retirement(m) === "retired").map((m) => m.id)).toEqual(
            [],
        );
    });
    it("has one well-formed entry per id", () => {
        expect(new Set(catalog.models.map((m) => m.id)).size).toBe(catalog.models.length);
        for (const m of catalog.models) {
            expect(m.id).toBe(m.provider + ":" + m.model);
            expect(m.source).toMatch(/^https:\/\//);
            expect(Number.isNaN(Date.parse(m.checked))).toBe(false);
            expect(m.capabilities.effort.every((e) => EFFORTS.includes(e))).toBe(true);
            if (m.defaultEffort) expect(m.capabilities.effort).toContain(m.defaultEffort);
            for (const r of [m.rates, m.rates.above?.rates, m.scheduled?.rates])
                for (const n of Object.values(r ?? {}))
                    if (typeof n === "number") expect(n).toBeGreaterThanOrEqual(0);
        }
        expect(catalog.get("openai:gpt-6.1-terra")?.name).toBe("GPT-6.1 Terra");
        expect(Object.isFrozen(catalog.models)).toBe(true);
    });
    it("prices xAI's long-context tier from 200K, and Gemini 4 cache writes from January", () => {
        const grok = catalog.get("xai:grok-4.3")!.rates;
        expect(costOf({ input: 200_000, output: 0 }, grok)).toBeCloseTo((200_000 * 2.5) / 1e6);
        expect(costOf({ input: 199_999, output: 0 }, grok)).toBeCloseTo((199_999 * 1.25) / 1e6);
        expect(catalog.get("anthropic:claude-sonnet-5-5")!.capabilities.thinking).toBe("always");
        expect(catalog.get("xai:grok-4.3")!.capabilities.effort).toEqual(["low", "medium"]);
        const neon = catalog.get("google:gemini-4-neon")!;
        expect(ratesAt(neon, new Date("2027-01-11")).cacheWrite).toBeUndefined();
        expect(ratesAt(neon, new Date("2027-01-12")).cacheWrite).toBeCloseTo(3.75);
    });
    it("prices cache reads and writes at the input rate when no rate is given", () => {
        expect(
            costOf(
                { input: 1e6, output: 0, cacheRead: 1e6, cacheWrite: 1e6 },
                { input: 2, output: 1 },
            ),
        ).toBe(6);
        const flash = catalog.get("google:gemini-3.8-flash")!;
        expect(ratesAt(flash, new Date("2026-12-31T23:59:59Z")).input).toBe(0.75);
        expect(ratesAt(flash, new Date("2027-01-01T00:00:00Z")).input).toBe(1.5);
    });
});
