import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const read = (file) => readFileSync(file, "utf8");
const manifest = JSON.parse(read("sdk/package.json"));
const files = globSync(["*.md", ".docs/**/*.md", "examples/*.md", "sdk/*.md", ".github/**/*.md"]);
const errors = [];
let links = 0;
let snippets = 0;

function anchors(file) {
    const ids = new Set();
    const content = read(file).replace(/^```[^\n]*\n[\s\S]*?^```$/gm, "");
    for (const [, title] of content.matchAll(/^#{1,6} (.+)$/gm)) {
        const slug = title
            .toLowerCase()
            .replace(/[^\p{L}\p{N}_ -]/gu, "")
            .replaceAll(" ", "-");
        let id = slug;
        for (let n = 1; ids.has(id); n++) id = slug + "-" + n;
        ids.add(id);
    }
    return ids;
}

for (const file of files) {
    const markdown = read(file);
    for (const [, image] of markdown.matchAll(/<img [^>]*src="([^"]+)"/g)) {
        if (!image.startsWith("https://") && !existsSync(path.join(path.dirname(file), image))) {
            errors.push(file + " has a missing image " + image);
        }
    }
    for (const [, destination] of markdown.matchAll(/\]\(([^)\n]+)\)/g)) {
        if (/^(https?:|mailto:)/.test(destination)) continue;
        const [ref, fragment] = destination.split("#");
        const target = ref ? path.join(path.dirname(file), decodeURIComponent(ref)) : file;
        links++;
        if (
            !existsSync(target) ||
            (fragment &&
                target.endsWith(".md") &&
                !anchors(target).has(decodeURIComponent(fragment)))
        ) {
            errors.push(file + " has a broken link to " + destination);
        }
    }
    for (const m of markdown.matchAll(/^```(ts|tsx|typescript)\n([\s\S]*?)^```$/gm)) {
        const [, language, code] = m;
        const line = markdown.slice(0, m.index).split("\n").length;
        const source = ts.createSourceFile(
            "block." + (language === "tsx" ? "tsx" : "ts"),
            code,
            ts.ScriptTarget.Latest,
        );
        snippets++;
        for (const error of source.parseDiagnostics) {
            errors.push(
                file +
                    " line " +
                    line +
                    " " +
                    ts.flattenDiagnosticMessageText(error.messageText, " "),
            );
        }
    }
}
for (const file of ["README.md", "sdk/README.md"]) {
    if (!read(file).includes(read("examples/basics/minimal.ts").trim()))
        errors.push(file + " has a stale first example");
}
for (const file of globSync("*/*.ts", { cwd: "examples" })) {
    if (!read("examples/README.md").includes("](" + file + ")"))
        errors.push("Missing example guide for " + file);
}
for (const file of ["sdk/README.md", ".docs/getting-started.md"]) {
    if (!read(file).includes("agentkit-sdk-" + manifest.version + ".tgz"))
        errors.push(file + " has a stale package name");
}
if (errors.length) throw new Error(errors.join("\n"));
process.stdout.write(
    `Checked ${files.length} documents, ${links} local links and ${snippets} TypeScript snippets.\n`,
);
