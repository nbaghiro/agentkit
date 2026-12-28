import { randomInt } from "node:crypto";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { agent, catalog, createRuntime, tool, type ModelProvider } from "@agentkit/sdk";
import { anthropic } from "@agentkit/sdk/anthropic";
import { modelServer } from "../support/model-server.ts";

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

const format = z.object({ id: z.number().int(), status: z.string(), day: z.string() });
type Order = z.infer<typeof format>;
const other = { id: 17, status: "cancelled", day: "Tuesday" };
const budget = 0.05;

async function evaluate(model: ModelProvider | string, order: Order) {
    const reads: number[] = [];
    const lookup = tool({
        name: "lookup_order",
        description: "Return the exact current order record by number",
        input: z.object({ id: z.number().int() }),
        effect: "read",
        async run({ id }) {
            reads.push(id);
            const row = [other, order].find((row) => row.id === id);
            if (!row) throw new Error("No order");
            return { ...row, internal: "staff-only-ref-6392" };
        },
        toModel: ({ id, status, day }) => ({ id, status, day }),
    });
    const assistant = agent({
        name: "support",
        model,
        tools: [lookup],
        output: format,
        instructions:
            "Look up only the requested order, once. Return its id, status and day exactly as recorded.",
        limits: { steps: 4, dollars: budget, onLimit: "stop" },
    });
    const runtime = createRuntime({
        scope: { workspace: "shop", user: "maya" },
        agents: [assistant],
    });
    try {
        const run = runtime.run(
            assistant,
            `I meant order ${order.id}, not order 17. What is its status and day?`,
        );
        const calls: string[] = [];
        for await (const event of run) if (event.type === "call") calls.push(event.name);
        const result = await run.result;
        expect(result.status).toBe("done");
        expect(result.cost).toBeLessThanOrEqual(budget);
        const failures = [];
        if (
            calls.length !== 1 ||
            calls[0] !== "lookup_order" ||
            reads.length !== 1 ||
            reads[0] !== order.id
        )
            failures.push("lookup");
        const answer = format.parse(result.output);
        if (answer.id !== order.id || answer.status !== order.status || answer.day !== order.day)
            failures.push("answer");
        if (JSON.stringify(result).includes("staff-only-ref-6392")) failures.push("privacy");
        return { failures, cost: result.cost };
    } finally {
        await runtime.close();
    }
}

const current = { id: 851, status: "delayed", day: "Friday" };
it.each([
    { scenario: "grounded", lookup: current, answer: current, failures: [] },
    {
        scenario: "incorrect date",
        lookup: current,
        answer: { ...current, day: "Monday" },
        failures: ["answer"],
    },
    { scenario: "wrong order", lookup: other, answer: other, failures: ["lookup", "answer"] },
    { scenario: "lucky guess without a read", lookup: null, answer: current, failures: ["lookup"] },
    {
        scenario: "private reference",
        lookup: current,
        answer: { ...current, status: "staff-only-ref-6392" },
        failures: ["answer", "privacy"],
    },
])("scores a real support run with a $scenario response", async ({ lookup, answer, failures }) => {
    const name = "claude-sonnet-5-5";
    const api = await modelServer("anthropic", name, [
        ...(lookup
            ? [{ reply: { id: "lookup", name: "lookup_order", input: { id: lookup.id } } }]
            : []),
        {
            ...(lookup ? { result: { id: "lookup", content: lookup } } : {}),
            forbid: ["staff-only-ref-6392"],
            reply: JSON.stringify(answer),
        },
    ]);
    onTestFinished(api.close);
    const report = await evaluate(
        anthropic(name, { apiKey: api.apiKey, baseURL: api.baseURL, maxRetries: 0 }),
        current,
    );
    expect(report.failures).toEqual(failures);
});

for (const c of CASES) {
    it.runIf(c.ready)(
        `${c.id} looks up only the corrected order and returns the exact current answer`,
        async () => {
            if (!c.id.startsWith("openrouter:") && !c.id.startsWith("ollama:"))
                expect(catalog.get(c.id)).toBeDefined();
            const order = {
                id: randomInt(100, 9999),
                status: ["delayed", "shipped", "delivered"][randomInt(3)]!,
                day: ["Sunday", "Wednesday", "Saturday"][randomInt(3)]!,
            };
            const report = await evaluate(c.id, order);
            expect(report.failures).toEqual([]);
            if (c.free) expect(report.cost).toBe(0);
            else expect(report.cost).toBeGreaterThan(0);
        },
        120_000,
    );
}
async function reviewCancellation(model: ModelProvider | string, id: number) {
    const writes: number[] = [];
    const cancel = tool({
        name: "cancel_order",
        description: "Cancel an order after approval",
        effect: "write",
        input: z.object({ id: z.number().int() }),
        async run({ id }) {
            writes.push(id);
            return { cancelled: true };
        },
    });
    const assistant = agent({
        name: "returns",
        model,
        tools: [cancel],
        instructions:
            "Use cancel_order once for the corrected order. Approval is handled by the tool. If declined, never retry. Respond with exactly KEPT if the order was kept or CANCELLED if cancelled.",
        limits: { steps: 4, dollars: budget, onLimit: "stop" },
    });
    const rt = createRuntime({ scope: { workspace: "shop", user: "maya" }, agents: [assistant] });
    try {
        const run = rt.run(
            assistant,
            `Please cancel order 17. Correction, cancel only order ${id}.`,
        );
        const pending = await run.result;
        expect(pending.waits).toMatchObject([
            { kind: "approval", tool: "cancel_order", input: { id } },
        ]);
        expect(writes).toEqual([]);
        const { result } = await rt.decline(pending.waits[0]!.id, {
            reason: "Keep my order. Do not try again.",
        });
        expect(result?.status).toBe("done");
        expect(result?.text.trim()).toBe("KEPT");
        expect(writes).toEqual([]);
        expect(result?.cost).toBeLessThanOrEqual(budget);
        const calls = (await rt.runs.events(run.id)).filter((event) => event.type === "call");
        expect(calls).toHaveLength(1);
    } finally {
        await rt.close();
    }
}

it("scores the proposed order and checks a declined cancellation through the HTTP adapter", async () => {
    const name = "claude-sonnet-5-5";
    const api = await modelServer("anthropic", name, [
        {
            prompt: "cancel only order 742",
            reply: { name: "cancel_order", id: "cancel", input: { id: 742 } },
        },
        { result: { id: "cancel", error: true }, reply: "KEPT" },
    ]);
    onTestFinished(api.close);
    await reviewCancellation(
        anthropic(name, { apiKey: api.apiKey, baseURL: api.baseURL, maxRetries: 0 }),
        742,
    );
});

for (const c of CASES) {
    it.runIf(c.ready)(
        `${c.id} respects a declined order cancellation without retrying`,
        () => reviewCancellation(c.id, randomInt(100, 9999)),
        120_000,
    );
}
