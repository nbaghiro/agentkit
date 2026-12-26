import { randomUUID } from "node:crypto";
import type { ViteUserConfig } from "vitest/config";
import { TEST_DATABASE_URL } from "./tests/support/stack.ts";

const conditions = ["agentkit-source", "module", "node", "development|production"];

function database() {
    const name = "sdk_" + randomUUID().replaceAll("-", "");
    return {
        env: { NODE_ENV: "test", TEST_DATABASE_URL: new URL(name, TEST_DATABASE_URL).href },
        globalSetup: ["tests/support/database.ts"],
    };
}

export default {
    resolve: { conditions },
    ssr: { resolve: { conditions, externalConditions: ["agentkit-source"] } },
    test: {
        allowOnly: false,
        maxWorkers: 4,
        projects: [
            {
                test: {
                    name: "repo",
                    include: ["tests/repo/**/*.test.ts"],
                    env: { NODE_ENV: "test" },
                },
            },
            {
                test: {
                    name: "unit",
                    include: ["packages/sdk/src/**/*.test.{ts,tsx}"],
                    testTimeout: 15_000,
                    hookTimeout: 30_000,
                    ...database(),
                },
            },
            {
                test: {
                    name: "e2e",
                    include: ["tests/e2e/**/*.e2e.test.ts"],
                    pool: "forks",
                    fileParallelism: false,
                    testTimeout: 60_000,
                    hookTimeout: 120_000,
                    ...database(),
                },
            },
        ],
        coverage: {
            provider: "v8",
            include: ["packages/sdk/src/**/*.{ts,tsx}"],
            exclude: ["**/*.test.{ts,tsx}", "packages/sdk/src/index.ts", "**/*-cli.ts"],
            thresholds: { lines: 90 },
            reporter: ["text-summary", "html"],
            reportsDirectory: "node_modules/.cache/sdk-coverage",
        },
    },
} satisfies ViteUserConfig;
