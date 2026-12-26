import { repositoryFiles } from "./files.ts";
import { readFileSync } from "node:fs";
import path from "node:path";
import { format, resolveConfig } from "prettier";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");
const eslint = new ESLint({ cwd: ROOT });

type Severity = "error" | "off";

async function rulesFor(file: string): Promise<Record<string, Severity>> {
    const config = await eslint.calculateConfigForFile(path.join(ROOT, file));
    const rules: Record<string, Severity> = {};
    for (const [name, entry] of Object.entries(config?.rules ?? {})) {
        const level = Array.isArray(entry) ? entry[0] : entry;
        rules[name] = level === 2 ? "error" : "off";
    }
    return rules;
}

const EVERYWHERE = [
    "@typescript-eslint/ban-ts-comment",
    "@typescript-eslint/no-explicit-any",
    "@typescript-eslint/no-floating-promises",
    "@typescript-eslint/no-misused-promises",
    "@typescript-eslint/no-unsafe-argument",
    "@typescript-eslint/no-unsafe-call",
    "@typescript-eslint/no-unsafe-member-access",
    "@typescript-eslint/no-unsafe-return",
    "@typescript-eslint/no-unnecessary-type-assertion",
    "@typescript-eslint/only-throw-error",
    "no-console",
    "no-restricted-properties",
    "no-void",
];
const SOURCE_ONLY = [
    "@typescript-eslint/no-non-null-assertion",
    "@typescript-eslint/no-unsafe-assignment",
    "@typescript-eslint/unbound-method",
    "no-restricted-syntax",
];

// The files the test overrides cover, repeated here so relaxing a rule for more files takes a
// change to this list as well as to eslint.config.js.
const TEST_FILES = [
    "**/*.test.{ts,tsx}",
    "tests/**/*.{ts,tsx}",
    "packages/*/src/**/test-support.ts",
];

describe("the lint policy", () => {
    it("lints every TypeScript file with every rule, relaxing only the listed ones in tests", async () => {
        const problems: string[] = [];
        for (const file of await repositoryFiles("*.ts", "*.tsx", ":!*.d.ts")) {
            if (await eslint.isPathIgnored(path.join(ROOT, file))) {
                problems.push(`${file}: ignored`);
                continue;
            }
            const test = TEST_FILES.some((glob) => path.matchesGlob(file, glob));
            const rules = await rulesFor(file);
            for (const rule of test ? EVERYWHERE : [...EVERYWHERE, ...SOURCE_ONLY]) {
                if (rules[rule] !== "error") {
                    problems.push(`${file}: ${rule} is ${rules[rule] ?? "unset"}`);
                }
            }
        }
        expect(problems).toEqual([]);
    }, 60_000);

    it("checks React hooks in the components", async () => {
        const rules = await rulesFor("packages/sdk/src/react/Chat.tsx");
        expect(rules["react-hooks/rules-of-hooks"]).toBe("error");
    });

    it("ignores inline disable comments and reports unused ones", async () => {
        const config = await eslint.calculateConfigForFile(
            path.join(ROOT, "packages/sdk/src/runtime.ts"),
        );
        expect(config?.linterOptions).toMatchObject({
            noInlineConfig: true,
            reportUnusedDisableDirectives: 2,
        });
    });

    it("finds no suppression directive in the workspace source", async () => {
        const directive = [
            "eslint-disable",
            "eslint-enable",
            "@ts-ignore",
            "@ts-nocheck",
            "@ts-expect-error",
            "c8 ignore",
            "v8 ignore",
            "istanbul ignore",
            "prettier-ignore",
        ].join("|");
        const pattern = new RegExp(directive);
        const files = await repositoryFiles("*.ts", "*.tsx", "*.js", "*.mjs", "*.cts", "*.mts");
        expect(
            files.filter(
                (file) =>
                    file !== "tests/repo/lint-policy.test.ts" &&
                    pattern.test(readFileSync(path.join(ROOT, file), "utf8")),
            ),
        ).toEqual([]);
    });
});

it("keeps four spaces and double quotes even when a string contains quotes", async () => {
    const filepath = path.join(ROOT, "example.ts");
    const config = await resolveConfig(filepath);
    const source = `function label(){return 'Say "hi"'}`;
    const expected = `function label() {\n    return "Say \\"hi\\"";\n}\n`;
    const options = { ...config, filepath };
    expect(await format(source, options)).toBe(expected);
    expect(await format(expected, options)).toBe(expected);
});
