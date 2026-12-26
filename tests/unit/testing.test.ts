import { describe, it } from "vitest";
import { ModelError } from "../../sdk/src/core/errors.ts";
import {
    providerContract,
    scriptedModel,
    toolCall,
    type Scenario,
    type Script,
} from "../../sdk/src/testing.ts";

const SCRIPTS: Record<Scenario, Script[]> = {
    text: ["Order 42 shipped."],
    tool_call: [[toolCall("lookup", { id: "42" }, "call_1")], "Order 42 shipped."],
    tool_calls: [[toolCall("lookup", { id: "42" }, "a"), toolCall("lookup", { id: "43" }, "b")]],
    closing: ["Order 42 shipped."],
    output: ["{\"answer\":\"shipped\"}"],
    refusal: [{ content: "", stop: "refusal" }],
    max_tokens: [{ content: "Order 42 shi", stop: "max_tokens" }],
    context_window: [{ content: "", stop: "context_window" }],
    retryable: [new ModelError("scripted", "Overloaded", { retryable: true })],
    fatal: [new ModelError("scripted", "Bad key")],
    abort: [],
    replay: [],
    sibling: [],
    dropped: [],
    unfinished: [],
};

describe("scriptedModel contract", () => {
    // The scripted model replies at once and plays back what it is given, so it can't wait for
    // an abort, drop another provider's reasoning or lose its connection.
    for (const c of providerContract({
        make(scenario) {
            const model = scriptedModel(SCRIPTS[scenario]);
            return { provider: model, sent: () => model.requests.map((r) => JSON.stringify(r)) };
        },
        skip: ["abort", "replay", "sibling", "dropped", "unfinished"],
    }))
        it(c.name, c.run);
});
