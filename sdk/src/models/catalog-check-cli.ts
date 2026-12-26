import { catalog } from "./catalog.ts";
import { compare } from "./catalog-check.ts";

// `pnpm catalog:check`: prints how the catalog differs from models.dev and OpenRouter. Check each
// line against the provider's own pricing page before changing the catalog.
async function load(url: string): Promise<unknown> {
    try {
        const response = await fetch(url, { headers: { accept: "application/json" } });
        if (response.ok) return await response.json();
        process.stderr.write(`${url} returned ${response.status}\n`);
    } catch (error) {
        process.stderr.write(
            `${url} failed: ${error instanceof Error ? error.message : "error"}\n`,
        );
    }
    return undefined;
}
const [dev, router] = await Promise.all([
    load("https://models.dev/api.json"),
    load("https://openrouter.ai/api/v1/models"),
]);
const lines = compare(
    catalog.models,
    dev as Parameters<typeof compare>[1],
    router as Parameters<typeof compare>[2],
);
process.stdout.write(
    lines.length ? lines.join("\n") + "\n" : "The catalog matches models.dev and OpenRouter.\n",
);
