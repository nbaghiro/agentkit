import { describe, expect, it } from "vitest";
import { catalog } from "../../../sdk/src/models/catalog.ts";
import { compare } from "../../../sdk/src/models/catalog-check.ts";

describe("catalog:check", () => {
    it("lists price, limit and listing differences without changing the catalog", () => {
        const terra = catalog.get("openai:gpt-6.1-terra")!;
        const opus = catalog.get("anthropic:claude-opus-5-6")!;
        const before = JSON.stringify(catalog.models);
        const lines = compare(
            [terra, opus],
            {
                openai: {
                    models: {
                        "gpt-6.1-terra": {
                            cost: { input: 1, output: 6, cache_read: 0.05 },
                            limit: { context: 1_050_000, output: 64_000 },
                        },
                        "gpt-7": {},
                    },
                },
                anthropic: { models: {} },
            },
            {
                data: [
                    {
                        id: "anthropic/claude-opus-5.6",
                        pricing: { prompt: "0.000004", completion: "0.000025" },
                    },
                ],
            },
        );
        expect(lines).toEqual([
            "openai:gpt-6.1-terra: output 5 here, 6 on models.dev",
            "openai:gpt-6.1-terra: max output 128000 here, 64000 on models.dev",
            "openai:gpt-6.1-terra: not on OpenRouter",
            "anthropic:claude-opus-5-6: not on models.dev",
            "anthropic:claude-opus-5-6: output 20 here, 25 on OpenRouter",
            "openai:gpt-7: on models.dev, not in the catalog",
        ]);
        expect(JSON.stringify(catalog.models)).toBe(before);
        expect(compare([terra], undefined, undefined)).toEqual([]);
    });
});
