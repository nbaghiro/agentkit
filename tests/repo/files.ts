import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const root = path.resolve(import.meta.dirname, "../..");

export async function repositoryFiles(...patterns: string[]): Promise<string[]> {
    const { stdout } = await promisify(execFile)(
        "git",
        ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...patterns],
        { cwd: root },
    );
    return stdout.split("\0").filter((file) => file && existsSync(path.join(root, file)));
}
