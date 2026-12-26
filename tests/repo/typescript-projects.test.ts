import { repositoryFiles } from "./files.ts";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");

const REQUIRED: Record<string, boolean> = {
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    noImplicitOverride: true,
    noImplicitReturns: true,
    noFallthroughCasesInSwitch: true,
    noUnusedLocals: true,
    noUnusedParameters: true,
    forceConsistentCasingInFileNames: true,
    isolatedModules: true,
    verbatimModuleSyntax: true,
};
// `strict` turns these on, so a project that sets one to false has weakened it.
const STRICT_FAMILY = [
    "noImplicitAny",
    "noImplicitThis",
    "strictNullChecks",
    "strictFunctionTypes",
    "strictBindCallApply",
    "strictPropertyInitialization",
    "strictBuiltinIteratorReturn",
    "useUnknownInCatchVariables",
    "alwaysStrict",
];

function parse(config: string): ts.ParsedCommandLine {
    const parsed = ts.getParsedCommandLineOfConfigFile(path.join(ROOT, config), undefined, {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
            throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
        },
    });
    if (!parsed) {
        throw new Error(`Could not read ${config}`);
    }
    return parsed;
}

describe("the TypeScript projects", () => {
    it("are each strict, with no flag turned back off", async () => {
        const configs = (await repositoryFiles("*tsconfig*.json")).filter(
            (config) => !["tsconfig.json", "tsconfig.base.json"].includes(config),
        );
        expect(configs).toContain("packages/sdk/tsconfig.build.json");
        for (const config of configs) {
            const options = parse(config).options;
            for (const [flag, value] of Object.entries(REQUIRED)) {
                expect({ config, flag, value: options[flag] }).toEqual({ config, flag, value });
            }
            for (const flag of STRICT_FAMILY) {
                expect({ config, flag, value: options[flag] }).not.toEqual({
                    config,
                    flag,
                    value: false,
                });
            }
            expect({ config, skipDefaultLibCheck: options.skipDefaultLibCheck }).toEqual({
                config,
                skipDefaultLibCheck: undefined,
            });
        }
    });

    it("check every TypeScript file, so none escapes `tsc -b`", async () => {
        const built = parse("tsconfig.json").projectReferences ?? [];
        const checked = new Set<string>();
        for (const reference of built) {
            const config = reference.path.endsWith(".json")
                ? reference.path
                : path.join(reference.path, "tsconfig.json");
            for (const file of parse(path.relative(ROOT, config)).fileNames) {
                checked.add(path.relative(ROOT, file));
            }
        }
        const files = await repositoryFiles("*.ts", "*.tsx", "*.mts", "*.cts");
        expect(files.filter((file) => !checked.has(file))).toEqual([]);
    });
});
