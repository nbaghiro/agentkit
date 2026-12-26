import { execFileSync } from "node:child_process";
import { globSync } from "node:fs";
import { basename } from "node:path";

const examples = new Map(globSync("examples/*/*.ts").map((file) => [basename(file, ".ts"), file]));
const file = examples.get(process.argv[2] ?? "minimal");
if (!file) {
    throw new Error("Choose an example from " + [...examples.keys()].sort().join(", "));
}
execFileSync("pnpm", ["--filter", "@agentkit/sdk", "build"], { stdio: "inherit" });
execFileSync(process.execPath, [file], { stdio: "inherit" });
