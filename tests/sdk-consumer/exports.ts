import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { demo, playground } from "@agentkit/sdk/playground";

const root = process.argv[2];
if (!root) {
    throw new Error("Pass the installed package folder");
}
for (const file of readdirSync(path.join(root, "dist/esm"), {
    recursive: true,
    encoding: "utf8",
})) {
    if (/\.test\.|-cli\.|test-support|fixtures/.test(file)) {
        throw new Error(`Development file shipped in SDK: ${file}`);
    }
}
const manifest: unknown = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const exportsMap =
    typeof manifest === "object" && manifest !== null && "exports" in manifest
        ? manifest.exports
        : undefined;
if (typeof exportsMap !== "object" || exportsMap === null) {
    throw new Error("The package has no export map");
}
const shipped = (file: unknown) =>
    typeof file === "string" && file.startsWith("./dist/esm/") && existsSync(path.join(root, file));
for (const [name, target] of Object.entries(exportsMap)) {
    if (name === "./package.json") continue;
    const conditions: Record<string, unknown> =
        typeof target === "object" && target !== null ? { ...target } : {};
    if (
        !shipped(conditions.types) ||
        !shipped(conditions.default) ||
        !Object.values(conditions).every(shipped)
    ) {
        throw new Error(`Missing export ${name}`);
    }
}

const { origin, server } = await playground(demo());
try {
    const page = await (await fetch(origin)).text();
    if (!page.includes("Agentkit Playground")) {
        throw new Error("The playground page did not load");
    }
} finally {
    server.close();
}
