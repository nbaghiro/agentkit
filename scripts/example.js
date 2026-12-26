import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";

const name = process.argv[2] ?? "minimal";
const files = readdirSync("examples").filter((file) => file.endsWith(".ts"));
if (!files.includes(name + ".ts")) {
    throw new Error("Choose an example from " + files.map((file) => file.slice(0, -3)).join(", "));
}
execFileSync("pnpm", ["--filter", "@agentkit/sdk", "build"], { stdio: "inherit" });
execFileSync(process.execPath, ["examples/" + name + ".ts"], { stdio: "inherit" });
