import { repositoryFiles } from "./files.ts";
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");

interface Manifest {
    name: string;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    exports?: Record<string, string | Record<string, string>>;
}

function targets(exportsMap: Manifest["exports"]): string[] {
    return Object.values(exportsMap ?? {}).flatMap((target) =>
        typeof target === "string" ? [target] : Object.values(target),
    );
}

function manifest(dir: string): Manifest {
    return JSON.parse(readFileSync(path.join(ROOT, dir, "package.json"), "utf8")) as Manifest;
}

function ownerOf(file: string): string {
    const [top, name] = file.split("/");
    if (top === "packages" && name) {
        return `packages/${name}`;
    }
    return top === "tests" || top === "examples" ? top : ".";
}

function isTest(file: string): boolean {
    return /\.test\.tsx?$/.test(file) || file.startsWith("tests/");
}

function packageName(specifier: string): string {
    const parts = specifier.split("/");
    return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier);
}

const BUILTINS = new Set(builtinModules);
let files: string[] = [];
const workspace = new Map<string, string>();

beforeAll(async () => {
    files = await repositoryFiles("*.ts", "*.tsx");
    for (const file of await repositoryFiles("packages/*/package.json")) {
        const dir = path.dirname(file);
        workspace.set(manifest(dir).name, dir);
    }
});

function importsOf(file: string): string[] {
    const text = readFileSync(path.join(ROOT, file), "utf8");
    return ts.preProcessFile(text, true, true).importedFiles.map((entry) => entry.fileName);
}

describe("imports across the workspace", () => {
    it("name only declared dependencies and published entry points", () => {
        const problems: string[] = [];
        for (const file of files) {
            const owner = ownerOf(file);
            const own = manifest(owner);
            const declared = new Set(
                Object.keys({
                    ...own.dependencies,
                    ...own.peerDependencies,
                    ...(isTest(file) || owner === "." ? own.devDependencies : {}),
                }),
            );
            // The root tooling may use the root's own dev tools wherever it runs.
            const rootTools = new Set(Object.keys(manifest(".").devDependencies ?? {}));
            for (const specifier of importsOf(file)) {
                if (specifier.startsWith(".")) {
                    const target = path.normalize(path.join(path.dirname(file), specifier));
                    // The repository checks read the root's own config, which is theirs to read.
                    const rootConfig = file.startsWith("tests/repo/") && !target.includes("/");
                    if (
                        owner !== "." &&
                        !rootConfig &&
                        !target.startsWith(owner + "/") &&
                        target !== owner
                    ) {
                        problems.push(`${file}: ${specifier} leaves ${owner}`);
                    }
                    continue;
                }
                if (specifier.startsWith("node:") || BUILTINS.has(specifier)) {
                    continue;
                }
                const name = packageName(specifier);
                if (name === own.name) {
                    problems.push(`${file}: imports its own package by name`);
                    continue;
                }
                const isTypes = declared.has(`@types/${name}`);
                if (!declared.has(name) && !isTypes && !(isTest(file) && rootTools.has(name))) {
                    problems.push(`${file}: ${name} is not declared by ${owner}`);
                }
                const sibling = workspace.get(name);
                if (sibling) {
                    const entry = "." + specifier.slice(name.length);
                    const exportsMap = manifest(sibling).exports ?? {};
                    if (!(entry in exportsMap)) {
                        problems.push(`${file}: ${specifier} is not an export of ${name}`);
                    }
                }
            }
        }
        expect(problems).toEqual([]);
    });

    it("keep the SDK independent of other workspace packages", () => {
        const sdk = files.filter((file) => file.startsWith("packages/sdk/src/") && !isTest(file));
        expect(sdk.length).toBeGreaterThan(5);
        const leaks = sdk.flatMap((file) =>
            importsOf(file)
                .filter((specifier) => specifier.startsWith("@agentkit/"))
                .map((specifier) => `${file}: ${specifier}`),
        );
        expect(leaks).toEqual([]);
    });

    it("load modules with static specifiers and without require", () => {
        const problems: string[] = [];
        for (const file of files.filter((name) => !isTest(name))) {
            const text = readFileSync(path.join(ROOT, file), "utf8");
            if (/\brequire\(|createRequire/.test(text)) {
                problems.push(`${file}: uses require`);
            }
            if (/\bimport\(\s*[^"'\s]/.test(text)) {
                problems.push(`${file}: imports a computed specifier`);
            }
        }
        expect(problems).toEqual([]);
    });

    it("export only files that exist", () => {
        const missing: string[] = [];
        for (const dir of [...workspace.values(), "tests"]) {
            for (const target of targets(manifest(dir).exports)) {
                // The SDK's `types` and `default` targets are its build output.
                if (target.startsWith("./dist/")) {
                    continue;
                }
                if (!existsSync(path.join(ROOT, dir, target))) {
                    missing.push(`${dir}: ${target}`);
                }
            }
        }
        expect(missing).toEqual([]);
    });
});
