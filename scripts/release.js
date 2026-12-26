import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

const { version, name, homepage } = JSON.parse(readFileSync("sdk/package.json", "utf8"));
const tag = "v" + version;
if (process.argv[2] && process.argv[2] !== tag) throw new Error("Expected release tag " + tag);
const directory = "sdk/dist/release";
const archive = "agentkit-sdk-" + version + ".tgz";
const file = path.join(directory, archive);
const packed = JSON.parse(
    execFileSync("tar", ["-xOf", file, "package/package.json"], { encoding: "utf8" }),
);
if (packed.name !== name || packed.version !== version) throw new Error("Wrong package in archive");
const changelog = readFileSync(".docs/project/changelog.md", "utf8");
const notes = changelog
    .split("\n## " + version + "\n")[1]
    ?.split("\n## ")[0]
    ?.trim();
if (!notes) throw new Error("Missing release notes for " + version);
const repository = process.env.GITHUB_REPOSITORY
    ? `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${process.env.GITHUB_REPOSITORY}`
    : homepage;
const releaseNotes = notes.replace(
    /\]\(([^)]+)\)/g,
    (_, link) => `](${new URL(link, `${repository}/blob/${tag}/.docs/project/`)})`,
);
const sum = createHash("sha256").update(readFileSync(file)).digest("hex");
writeFileSync(path.join(directory, "SHA256SUMS"), sum + "  " + archive + "\n");
writeFileSync(path.join(directory, "notes.md"), releaseNotes + "\n\nSHA-256 `" + sum + "`\n");
process.stdout.write("Verified " + archive + " for " + tag + "\n");
