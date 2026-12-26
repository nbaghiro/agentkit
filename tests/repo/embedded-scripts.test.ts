import { readFileSync } from "node:fs";
import path from "node:path";
import { Script } from "node:vm";
import js from "@eslint/js";
import { ESLint } from "eslint";
import globals from "globals";
import ts from "typescript";
import { expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");

function pageText(file: string, name: string): string {
    const source = ts.createSourceFile(
        file,
        readFileSync(path.join(ROOT, file), "utf8"),
        ts.ScriptTarget.Latest,
        true,
    );
    let text: string | undefined;
    source.forEachChild(function visit(node) {
        if (ts.isVariableDeclaration(node) && node.name.getText() === name && node.initializer) {
            const value = ts.isTaggedTemplateExpression(node.initializer)
                ? node.initializer.template
                : node.initializer;
            if (!ts.isNoSubstitutionTemplateLiteral(value)) {
                throw new Error(`${file}: ${name} has to be a template with no substitutions`);
            }
            text = ts.isTaggedTemplateExpression(node.initializer)
                ? (value.rawText ?? value.text)
                : value.text;
        }
        node.forEachChild(visit);
    });
    if (text === undefined) {
        throw new Error(`${file} has no ${name}`);
    }
    return text;
}

const eslint = new ESLint({
    overrideConfigFile: true,
    overrideConfig: [
        js.configs.recommended,
        {
            languageOptions: {
                ecmaVersion: 2023,
                sourceType: "script",
                globals: { ...globals.browser },
            },
            rules: { "no-console": "error", eqeqeq: "error" },
        },
    ],
});

it("parses and lints the playground’s embedded JavaScript", async () => {
    const scripts = [
        ...pageText("packages/sdk/src/playground.ts", "page").matchAll(
            /<script\b[^>]*>([\s\S]*?)<\/script>/g,
        ),
    ].map((match) => match[1] ?? "");
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) {
        expect(() => new Script(script)).not.toThrow();
        const [result] = await eslint.lintText(script);
        expect(
            result?.messages.map((m) => `${m.line}:${m.column} ${m.ruleId}: ${m.message}`),
        ).toEqual([]);
    }
});
