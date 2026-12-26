import assert from "node:assert/strict";
import { agent, askUser, createRuntime, tool } from "@agentkit/sdk";
import { scriptedModel, toolCall } from "@agentkit/sdk/testing";
import { z } from "zod";
const maya = { workspace: "north", user: "maya" };

const accounts = new Map<string, string>();
let reads = 0;
const availability = tool({
    name: "free_slots",
    description: "Find 30-minute openings tomorrow in Toronto time",
    input: z.object({ calendar: z.enum(["work", "personal"]) }),
    effect: "read",
    connection: "calendar",
    async run({ calendar }, ctx) {
        assert.equal(ctx.credential, "maya-calendar-account");
        reads++;
        return { calendar, slots: ["14:00"] };
    },
});
const planner = agent({
    name: "planner",
    instructions: "Ask which calendar to use. Report openings without booking.",
    tools: [askUser, availability],
    model: scriptedModel([
        [toolCall("ask_user", { question: "Which calendar?", options: ["work", "personal"] })],
        [toolCall("free_slots", { calendar: "work" }, "slots")],
        "You're free from 2 to 2:30 pm Toronto time. I haven't booked anything.",
    ]),
});
const sdk = createRuntime({
    scope: maya,
    agents: [planner],
    async credentials(provider, scope, use) {
        if (provider !== "calendar" || !scope.user || use.audience === "shared") return;
        return accounts.get(`${scope.workspace}/${scope.user}`);
    },
});

const run = sdk.run(planner, "Find half an hour for a portfolio review tomorrow.");
const [question] = (await run.result).waits;
assert(question?.kind === "question");
const next = await sdk.answer(question.id, "work");
const link = next.result?.waits[0];
assert(link?.kind === "connection");
assert.equal(link.run, run.id);
assert.equal(reads, 0);

accounts.set("north/maya", "maya-calendar-account");
const done = await sdk.answer(link.id);
assert.equal(done.result?.status, "done");
assert.equal(reads, 1);
process.stdout.write(
    JSON.stringify(["2", question.kind, "→", link.kind, "→", done.result?.text]) + "\n",
);
await sdk.close();
