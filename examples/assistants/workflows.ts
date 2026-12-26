import assert from "node:assert/strict";
import { agent, createRuntime, memoryStore, tool, workflow } from "@agentkit/sdk";
import { scriptedModel } from "@agentkit/sdk/testing";
import { z } from "zod";
const maya = { workspace: "north", user: "maya" };

const task = z.object({ owner: z.enum(["maya", "lee"]), title: z.string().min(1) });
const plan = z.object({ tasks: z.array(task).min(1).max(10) });
const expected = {
    tasks: [
        { owner: "maya", title: "Publish the checklist" },
        { owner: "lee", title: "Test checkout" },
    ],
};
const model = scriptedModel([JSON.stringify(expected)]);
const extractor = agent({
    name: "extractor",
    instructions: "Extract only explicitly assigned launch tasks.",
    model,
    output: plan,
});
const board = new Map<string, z.infer<typeof task>[]>();
const createTasks = tool({
    name: "create_tasks",
    description: "Create a reviewed batch of tasks on the launch board",
    input: plan,
    effect: "write",
    async run({ tasks }, ctx) {
        assert.equal(ctx.workspace, "north");
        board.set(ctx.callId, tasks);
        return { created: tasks.length };
    },
});
let loads = 0;
let notes = "Maya will publish the checklist. Lee will test checkout.";
const followUp = workflow({
    name: "meeting_follow_up",
    input: z.object({ meeting: z.literal("launch-9") }),
    async run(ctx, { meeting }) {
        const snapshot = await ctx.step("load_notes", async () => {
            loads++;
            return { meeting, notes };
        });
        const proposal = await ctx.agent(extractor, snapshot.notes);
        return ctx.tool(createTasks, proposal);
    },
});

const store = memoryStore();
const open = () =>
    createRuntime({
        scope: maya,
        store,
        agents: [extractor],
        workflows: [followUp],
    });
const first = open();
const run = first.run(followUp, { meeting: "launch-9" });
const [review] = (await run.result).waits;
assert(review?.kind === "approval" && review.tool === "create_tasks");
assert.deepEqual(review.input, expected);
assert.equal(board.size, 0);
await first.close();

notes = "Later edit — add a third task.";
const second = open();
const saved = await second.waits.get(review.id);
assert(saved);
assert.deepEqual(saved.input, expected);
const decision = await second.approve(saved.id);
assert.equal(decision.result?.status, "done");
assert.deepEqual(decision.result?.output, { created: 2 });
assert.equal(loads, 1);
assert.equal(model.requests.length, 1);
assert.deepEqual([...board.values()], [expected.tasks]);
process.stdout.write(
    JSON.stringify(["5", decision.result?.output, { loads, extractions: model.requests.length }]) +
        "\n",
);
await second.close();
