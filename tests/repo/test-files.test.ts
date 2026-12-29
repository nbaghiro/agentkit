import { repositoryFiles } from "./files.ts";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import config from "../../vitest.config.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");

describe("the test files", () => {
    it("each belong to exactly one Vitest project", async () => {
        const all = config.test.projects.map((project) => project.test);
        expect(all.map((project) => project.name).sort()).toEqual(["e2e", "repo", "unit"]);
        const problems: string[] = [];
        for (const file of await repositoryFiles("*.test.ts", "*.test.tsx", "*.spec.ts")) {
            const owners = all.filter((project) =>
                project.include.some((glob) => path.matchesGlob(file, glob)),
            );
            if (owners.length !== 1) {
                problems.push(`${file}: ${owners.map((owner) => owner.name).join(", ") || "none"}`);
            }
        }
        expect(problems).toEqual([]);
    });

    it("each declare at least one test, so no file runs empty", async () => {
        const empty: string[] = [];
        for (const file of await repositoryFiles("*.test.ts", "*.test.tsx", "*.spec.ts")) {
            const text = readFileSync(path.join(ROOT, file), "utf8");
            if (!/\b(it|test)(\.each\([^)]*\))?\(|\bit\.runIf\(/.test(text)) {
                empty.push(file);
            }
        }
        expect(empty).toEqual([]);
    });

    it("refuse focused tests", () => {
        expect(config.test.allowOnly).toBe(false);
    });
});

const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as {
    scripts: Record<string, string>;
};

it("runs the repository, SDK and installed consumer checks locally and in CI", () => {
    const ci = readFileSync(".github/workflows/ci.yml", "utf8");
    for (const command of ["pnpm check", "pnpm test:repo", "pnpm test:sdk"]) {
        expect(ci).toContain("run: " + command + "\n");
    }
    expect(ci).toContain("playwright install --with-deps chromium firefox webkit");
    expect(ci).toContain("AGENTKIT_CHECK_PACKED_POSTGRES");
    expect(scripts.verify).toContain("pnpm check && pnpm test");
    expect(scripts.verify).toContain("AGENTKIT_CHECK_PACKED_POSTGRES=1 pnpm pack:sdk");
    expect(scripts.test).toBe("pnpm test:repo && pnpm test:sdk");
    expect(scripts["test:repo"]).toContain("--project repo");
    expect(scripts["test:sdk"]).toBe("sh scripts/test-sdk.sh");
    const sdk = readFileSync("scripts/test-sdk.sh", "utf8");
    expect(sdk).toContain("--project unit --coverage");
    expect(sdk).toContain("--project e2e --coverage");
    expect(sdk).toContain("--merge-reports");
    expect(sdk).toContain("--coverage.thresholds.lines=73");
    expect(sdk).toContain("--coverage.thresholds.branches=63");
    expect(config.test.coverage.thresholds.lines).toBeGreaterThanOrEqual(90);
});
