import path from "node:path";
import { describe, expect, it } from "vitest";
import { TYPE_CASES, checkTypeCases } from "../sdk-consumer/type-cases.ts";

describe("the SDK's public types", () => {
    it("reject each invalid call with the expected error, and accept the valid ones", () => {
        expect(TYPE_CASES.filter((c) => c.error === null)).toHaveLength(1);
        expect(checkTypeCases(path.resolve(import.meta.dirname, ".."), "bundler")).toEqual([]);
    }, 60_000);
});
