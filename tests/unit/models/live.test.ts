import { describe, expect, it } from "vitest";
import { z } from "zod";
import { agent, catalog, createRuntime, tool } from "../../../sdk/src/runtime.ts";

// Real calls, one short run per provider on its cheapest current model. They cost money, so they
// run only with AGENTKIT_LIVE=1 and the provider's key set: `pnpm models:live`.
const live = process.env.AGENTKIT_LIVE === "1";
const has = (...names: string[]) => live && names.some((n) => !!process.env[n]);
const CASES: { id: string; ready: boolean; free?: boolean }[] = [
    { id: "anthropic:claude-haiku-5-5", ready: has("ANTHROPIC_API_KEY") },
    { id: "openai:gpt-6-luna", ready: has("OPENAI_API_KEY") },
    { id: "google:gemini-3.5-flash-lite", ready: has("GEMINI_API_KEY", "GOOGLE_API_KEY") },
    { id: "xai:grok-4.3", ready: has("XAI_API_KEY") },
    {
        id: "openrouter:" + (process.env.AGENTKIT_LIVE_OPENROUTER_MODEL ?? "openai/gpt-6-luna"),
        ready: has("OPENROUTER_API_KEY"),
    },
    {
        id: "ollama:" + (process.env.AGENTKIT_LIVE_OLLAMA_MODEL ?? ""),
        ready: has("AGENTKIT_LIVE_OLLAMA_MODEL"),
        free: true,
    },
];
const scope = { workspace: "live", user: "smoke" };
const lookup = tool({
    name: "lookup_order",
    description: "Look up an order's status by its number",
    effect: "read",
    input: z.object({ id: z.number().int() }),
    async run({ id }) {
        return { id, status: "shipped", day: "Monday" };
    },
});

describe("live model calls", () => {
    for (const c of CASES) {
        it.runIf(c.ready)(
            `${c.id} calls a tool and answers with a structured result`,
            async () => {
                if (!c.id.startsWith("openrouter:") && !c.id.startsWith("ollama:"))
                    expect(catalog.get(c.id)).toBeDefined();
                const a = agent({
                    name: "smoke",
                    instructions: "Look orders up with the tool before answering.",
                    model: c.id,
                    tools: [lookup],
                    output: z.object({ status: z.string(), day: z.string() }),
                    limits: { steps: 4, dollars: 0.05 },
                });
                const runtime = createRuntime({ agents: [a], scope });
                const run = runtime.run(a, "What is the status of order 42, and which day?");
                const events = [];
                for await (const e of run) events.push(e);
                const result = await run.result;
                expect(result).toMatchObject({ status: "done", output: { status: "shipped" } });
                expect(events.some((e) => e.type === "call" && e.name === "lookup_order")).toBe(
                    true,
                );
                if (c.free) expect(result.cost).toBe(0);
                else expect(result.cost).toBeGreaterThan(0);
            },
            120_000,
        );
    }
});
