import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { promisify } from "node:util";
import { beforeAll, expect, it } from "vitest";

const execute = promisify(execFile);
const examples = readdirSync("examples").filter((file) => file.endsWith(".ts"));

beforeAll(async () => {
    await execute("pnpm", ["--filter", "@agentkit/sdk", "build"]);
});

it.each(examples)("runs the documented %s example against the built SDK", async (file) => {
    const { stdout } = await execute(process.execPath, ["examples/" + file], { timeout: 50000 });
    expect(stdout.trim().length).toBeGreaterThan(0);
    if (file === "minimal.ts") expect(stdout.trim()).toBe("Checkout is at noon.");
});
