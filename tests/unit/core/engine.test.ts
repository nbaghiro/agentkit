import { describe, expect, it } from "vitest";
import {
    decide,
    step,
    type State,
    type EngineInput,
    type Block,
    type Stop,
} from "../../../sdk/src/core/engine.ts";

const initial: State = {
    messages: [],
    pending: [],
    results: [],
    steps: 0,
    usage: { input: 0, output: 0 },
    cost: 0,
    model: 0,
};
function response(stop: Stop, content: Block[] = []): EngineInput {
    return {
        type: "modelDone",
        response: { type: "done", stop, content, usage: { input: 2, output: 3 }, cost: 0 },
        cost: 0.2,
    };
}
const first = { type: "tool_use", id: "1", name: "read", input: {} } as const;
const second = { ...first, id: "2" };

describe("engine", () => {
    it("folds a batch into one ordered tool result turn without mutating earlier states", () => {
        const batch = step(initial, response("tool_use", [first, second]));
        expect(step(initial, response("tool_use", [first, second]))).toEqual(batch);
        expect(batch.command).toEqual({ type: "checkCall", call: first });
        const a = step(batch.state, { type: "toolDone", output: "a", error: false });
        expect(a.command).toEqual({ type: "checkCall", call: second });
        const b = step(a.state, { type: "toolDone", output: "b", error: true });
        expect(b.command).toEqual({ type: "callModel", answer: false });
        expect(b.state.messages.at(-1)?.content).toMatchObject([
            { tool_use_id: "1", content: "a" },
            { tool_use_id: "2", content: "b", is_error: true },
        ]);
        expect(batch.state.pending).toHaveLength(2);
        expect(initial.messages).toEqual([]);
        expect(b.state.usage).toMatchObject({ input: 2, output: 3 });
    });
    it("fails safely on a refusal or a tool stop without calls", () => {
        expect(step(initial, response("refusal")).command).toMatchObject({
            type: "finish",
            status: "failed",
            code: "model_refused",
        });
        expect(step(initial, response("tool_use")).command).toMatchObject({
            type: "finish",
            status: "failed",
            code: "model_error",
        });
    });
    it("rejects duplicate tool ids and unexpected results", () => {
        expect(step(initial, response("tool_use", [first, first])).command).toMatchObject({
            status: "failed",
        });
        expect(() =>
            step(initial, { type: "toolDone", output: "no call", error: false }),
        ).toThrow();
    });
    it("never issues a tool command on a final answer, truncation, budget exhaustion or cancellation", () => {
        const last = { ...initial, steps: 1 };
        expect(step(last, { type: "started" }, { steps: 1 }).command).toMatchObject({
            status: "limit",
            code: "step_limit",
        });
        expect(step(last, response("tool_use", [first]), { steps: 1 }).command).toMatchObject({
            status: "limit",
        });
        expect(step(initial, response("max_tokens", [first])).command).toMatchObject({
            status: "limit",
            code: "max_tokens",
        });
        expect(
            step(initial, response("tool_use", [first]), { dollars: 0.2 }).command,
        ).toMatchObject({ status: "limit", code: "cost_limit" });
        expect(step(last, { type: "stop" }).command).toMatchObject({ status: "stopped" });
    });
    it("counts the closing summary inside the step limit", () => {
        // Three steps: two calls with tools, then one closing call that may not use them.
        let state = initial;
        const calls: boolean[] = [];
        let command = step(state, { type: "started" }, { steps: 3 }).command;
        while (command.type !== "finish") {
            if (command.type === "callModel") {
                calls.push(command.answer);
                ({ state, command } = step(
                    state,
                    command.answer
                        ? response("end_turn", [{ type: "text", text: "Done so far" }])
                        : response("tool_use", [{ ...first, id: String(calls.length) }]),
                    { steps: 3 },
                ));
            } else
                ({ state, command } = step(
                    state,
                    { type: "toolDone", output: "ok", error: false },
                    { steps: 3 },
                ));
        }
        expect(calls).toEqual([false, false, true]);
        expect(command).toMatchObject({ status: "limit", code: "step_limit", text: "Done so far" });
        expect(
            step({ ...initial, steps: 2 }, { type: "started" }, { steps: 3, onLimit: "stop" })
                .command,
        ).toEqual({ type: "callModel", answer: false });
    });
    it("keeps partial text and drops unfinished calls when the model is cut off", () => {
        const cut = step(
            initial,
            response("max_tokens", [{ type: "text", text: "Half an answer" }, first]),
        );
        expect(cut.command).toMatchObject({ status: "limit", text: "Half an answer" });
        expect(cut.state.messages.at(-1)?.content).toEqual([
            { type: "text", text: "Half an answer" },
        ]);
        const full = step(initial, response("context_window", [{ type: "text", text: "Part" }]));
        expect(full.command).toMatchObject({
            status: "limit",
            code: "context_window",
            text: "Part",
        });
        const refused = step(initial, {
            type: "modelDone",
            response: {
                type: "done",
                cost: 0,
                stop: "refusal",
                content: [{ type: "text", text: "I can" }],
                usage: { input: 1, output: 1 },
                refusal: { category: "cyber" },
            },
            cost: 0,
        });
        expect(refused.command).toMatchObject({
            status: "failed",
            code: "model_refused",
            detail: "cyber",
            text: "I can",
        });
    });
    it("continues a paused turn and drops empty text blocks", () => {
        const paused = step(initial, response("pause_turn", [{ type: "text", text: "" }]));
        expect(paused.command).toEqual({ type: "callModel", answer: false });
        // An empty reply isn't kept, since the API refuses an empty assistant turn.
        expect(paused.state.messages).toEqual([]);
        const retry = step(paused.state, { type: "retry", text: "Fix it" });
        expect(retry.command).toEqual({ type: "callModel", answer: false });
        expect(retry.state.messages.at(-1)).toEqual({
            role: "user",
            content: [{ type: "text", text: "Fix it" }],
        });
        // After an empty reply the retry note joins the user's turn instead of a second one.
        const asked = {
            ...initial,
            messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "Hi" }] }],
        };
        const empty = step(asked, response("end_turn", []));
        expect(empty.state.messages).toEqual(asked.messages);
        expect(step(empty.state, { type: "retry", text: "Answer" }).state.messages).toEqual([
            {
                role: "user",
                content: [
                    { type: "text", text: "Hi" },
                    { type: "text", text: "Answer" },
                ],
            },
        ]);
    });
    it("reports a finished answer that crosses the cost limit as done", () => {
        expect(
            step(initial, response("end_turn", [{ type: "text", text: "ok" }]), { dollars: 0.1 })
                .command,
        ).toMatchObject({ status: "done", text: "ok" });
    });
});

describe("tool policy", () => {
    const call = { name: "update", input: { amount: 50 }, id: "t" };
    it("combines access levels with company rules", () => {
        expect(decide(call, "read", "allow", {}).action).toBe("allow");
        expect(decide(call, "read", "ask", {}).action).toBe("ask");
        expect(decide(call, "write", "ask", {}).action).toBe("ask");
        expect(decide(call, "write", "allow", { block: ["write"] }).action).toBe("block");
        expect(decide(call, "delete", "allow", { ask: ["delete"] }).action).toBe("ask");
        expect(decide(call, "write", "block", { ask: ["write"] }).action).toBe("block");
        expect(decide(call, "write", { approvers: "finance" }, {}).action).toBe("ask");
        expect(decide(call, "read", { approvers: "finance" }, {}).action).toBe("allow");
    });
    it.each([51, "1", null, NaN, undefined])(
        "requires review for over-limit or nonnumeric amount %s",
        (amount) => {
            const rule = { askAbove: { amount: 50 }, approvers: "finance" } as const;
            expect(decide(call, "write", rule, {}).action).toBe("allow");
            expect(decide({ ...call, input: { amount } }, "write", rule, {})).toMatchObject({
                action: "ask",
                approvers: "finance",
            });
        },
    );
});
