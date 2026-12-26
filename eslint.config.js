import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

const TESTS = ["**/*.test.{ts,tsx}", "tests/**/*.{ts,tsx}", "packages/*/src/**/test-support.ts"];

// `x as unknown as T` turns off the type checker for a value.
const DOUBLE_ASSERTION = {
    selector: "TSAsExpression > TSAsExpression.expression",
    message: "Validate the value or give it a real type instead of asserting twice.",
};
// `x as never` fits any type, so it hides a mismatch the same way.
const NEVER_ASSERTION = {
    selector: "TSAsExpression > TSNeverKeyword.typeAnnotation",
    message: "Give the value a real type instead of asserting it as never.",
};
// SDK errors are AgentkitError, so callers can branch on `code`.
const BARE_ERROR = {
    selector: "ThrowStatement > NewExpression[callee.name=/^(Error|TypeError|RangeError)$/]",
    message: "Throw an AgentkitError with a code.",
};
const FOCUSED_OR_SKIPPED = ["describe", "it", "test", "suite"].flatMap((object) =>
    ["only", "skip", "todo", "fails", "skipIf"].map((property) => ({
        object,
        property,
        message: "Focused, skipped and expected-to-fail tests don't run in CI.",
    })),
);

export default tseslint.config(
    {
        ignores: ["**/node_modules/**", "**/dist/**", ".scratchpad/**", ".claude/**"],
    },
    {
        linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: "error" },
    },
    js.configs.recommended,
    ...tseslint.configs.recommendedTypeChecked,
    {
        files: ["**/*.{ts,tsx}"],
        languageOptions: {
            parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
        },
        rules: {
            "@typescript-eslint/ban-ts-comment": [
                "error",
                {
                    "ts-expect-error": true,
                    "ts-ignore": true,
                    "ts-nocheck": true,
                    "ts-check": false,
                },
            ],
            "@typescript-eslint/consistent-type-imports": "error",
            "@typescript-eslint/no-deprecated": "error",
            "@typescript-eslint/no-explicit-any": "error",
            "@typescript-eslint/no-non-null-assertion": "error",
            "@typescript-eslint/no-unused-vars": [
                "error",
                { argsIgnorePattern: "^_", ignoreRestSiblings: true },
            ],
            "@typescript-eslint/only-throw-error": "error",
            // An async function that never awaits is how a fake or adapter meets an async
            // interface. Floating and misused promises are what this config guards against.
            "@typescript-eslint/require-await": "off",
            "@typescript-eslint/return-await": ["error", "error-handling-correctness-only"],
            "@typescript-eslint/switch-exhaustiveness-check": [
                "error",
                { considerDefaultExhaustiveForUnions: true },
            ],
            "no-console": "error",
            "no-restricted-properties": ["error", ...FOCUSED_OR_SKIPPED],
            "no-restricted-syntax": ["error", DOUBLE_ASSERTION, NEVER_ASSERTION],
            "no-void": "error",
        },
    },
    {
        files: TESTS,
        rules: {
            // Tests index into rows they have just asserted on, hand methods to expect(), use
            // its asymmetric matchers, which Vitest types as any, and stand partial fakes in for
            // third-party clients such as pg's, whose overloads include a void callback form.
            "@typescript-eslint/no-misused-promises": [
                "error",
                { checksVoidReturn: { arguments: false } },
            ],
            "@typescript-eslint/no-non-null-assertion": "off",
            "no-restricted-syntax": "off",
            "@typescript-eslint/no-unsafe-assignment": "off",
            "@typescript-eslint/unbound-method": "off",
        },
    },
    {
        // The SDK is stricter: a `default` doesn't stand in for listing every member of a
        // union, and every error it throws carries a code.
        files: ["packages/sdk/src/**/*.{ts,tsx}"],
        ignores: TESTS,
        rules: {
            "@typescript-eslint/switch-exhaustiveness-check": [
                "error",
                { considerDefaultExhaustiveForUnions: false, requireDefaultForNonUnion: true },
            ],
            "no-restricted-syntax": ["error", DOUBLE_ASSERTION, NEVER_ASSERTION, BARE_ERROR],
        },
    },
    {
        files: ["packages/sdk/src/react/**/*.{ts,tsx}"],
        languageOptions: { globals: { ...globals.browser } },
        plugins: { "react-hooks": reactHooks },
        rules: reactHooks.configs.recommended.rules,
    },
    {
        files: ["**/*.{js,mjs,cjs}"],
        ...tseslint.configs.disableTypeChecked,
        languageOptions: { globals: { ...globals.node } },
    },
);
