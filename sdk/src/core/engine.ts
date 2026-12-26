import { AgentkitError } from "./errors.ts";

export type UserScope = Readonly<{ workspace: string; user: string }>;
// Work with no person behind it, such as a schedule the workspace added.
export type WorkspaceScope = Readonly<{ workspace: string; user?: undefined }>;
// Who a run, tool call or hook acts for. `if (scope.user)` narrows it to a person.
export type Scope = UserScope | WorkspaceScope;
// An empty user is the workspace itself, for work with no person behind it.
export type Actor = Readonly<{ workspace: string; user: string }>;
export const view = (actor: Actor): Scope =>
    actor.user
        ? Object.freeze({ workspace: actor.workspace, user: actor.user })
        : Object.freeze({ workspace: actor.workspace });
// A whole number and a unit: "250ms", "30s", "10m", "1h", "7d".
export type Duration = `${number}${"ms" | "s" | "m" | "h" | "d"}`;
export type Effect = "read" | "write" | "send" | "pay" | "delete";
export type Level = "allow" | "ask" | "block";
export type Rule = { askAbove?: Record<string, number>; approvers?: string };
export type Policy = {
    block?: Effect[];
    ask?: Effect[];
    waitsExpire?: Duration;
    grantsExpire?: Duration;
};
export type Call = { id: string; name: string; input: unknown };
// Token counts of one call. `input` counts prompt tokens neither read from nor written to the
// cache, and `output` every output token, thinking included; `reasoning` is the thinking part of
// `output` when the provider reports it.
export type Usage = {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    reasoning?: number;
};
// Text sent to the model past `max` characters is cut, with a note saying how much was left out.
export function clip(text: string, max = 32768) {
    return text.length <= max
        ? text
        : text.slice(0, max) + `\n[truncated ${text.length - max} characters]`;
}

// `origin` is the id of the provider that produced a block, such as "openai:gpt-6.1-terra". A
// thinking block, a redacted one, or a tool call with a signature is sent back only to that
// provider; a block without `origin` came from Anthropic. `signature` and `data` hold provider
// data that only that provider's adapter reads.
export type Block =
    | { type: "text"; text: string }
    | {
          type: "tool_use";
          id: string;
          name: string;
          input: unknown;
          signature?: string;
          origin?: string;
      }
    | { type: "tool_result"; tool_use_id: string; content: string; is_error: boolean }
    | { type: "thinking"; thinking: string; signature: string; origin?: string }
    | { type: "redacted_thinking"; data: string; origin?: string }
    // A file the person sent. `data` (base64) is filled in for the model call only, never stored.
    // `id` is the platform's id for the file, so its channel can fetch a fresh link.
    | {
          type: "file";
          name: string;
          mime: string;
          url?: string;
          id?: string;
          size?: number;
          data?: string;
      };
export type Message = { role: "user" | "assistant"; content: Block[] };
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];
export type ToolDefinition = {
    name: string;
    description: string;
    input_schema: Record<string, unknown>;
};
export interface ModelRequest {
    system: string;
    messages: Message[];
    tools: ToolDefinition[];
    // "none" keeps the tools defined, since history may hold calls, but asks for a text answer.
    toolChoice: "auto" | "none";
    // JSON Schema the final answer must match. Sent only to providers whose capabilities say
    // `output: true`.
    output?: Record<string, unknown>;
    effort?: Effort;
    // True when the next call in this run will resend this request as its prefix.
    cache: boolean;
    // A hash of the thread, or of the run when there is none, for providers that route calls
    // with the same key to the same cache.
    cacheKey?: string;
}
// Every stop a provider reports maps to one of these. "context_window" means the prompt and
// output filled the model's context; "pause_turn" asks for the same turn to continue.
export type Stop =
    "end_turn" | "tool_use" | "max_tokens" | "context_window" | "refusal" | "pause_turn";
export type ModelChunk =
    | { type: "text"; delta: string }
    | { type: "thinking"; delta: string }
    | {
          type: "done";
          stop: Stop;
          content: Block[];
          usage: Usage;
          // What the call cost in dollars, priced by the provider.
          cost: number;
          refusal?: { category?: string; explanation?: string };
      };
// What a model can do. The runtime checks agents against it at startup.
export interface Capabilities {
    tools: boolean;
    // Enforces a JSON Schema answer; otherwise the schema is described in the prompt.
    output: boolean;
    input: ("text" | "image" | "pdf" | "audio")[];
    // The effort levels it accepts; an empty list means it takes no effort setting.
    effort: Effort[];
    thinking: "always" | "optional" | "none";
    context: number;
    maxOutput: number;
}
export interface ModelProvider {
    id: string;
    stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelChunk>;
    // Unset fields mean tools, no enforced output and every effort level.
    capabilities?: Partial<Capabilities>;
}

export interface State {
    messages: Message[];
    pending: Call[];
    results: Block[];
    steps: number;
    usage: Usage;
    cost: number;
    model: number;
}
export type EngineInput =
    | { type: "started" }
    | {
          type: "modelDone";
          fallback?: boolean;
          response: Extract<ModelChunk, { type: "done" }>;
          cost: number;
      }
    | { type: "toolDone"; output: string; error: boolean }
    // A note to the model after its answer was rejected, asking it to answer again.
    | { type: "retry"; text: string }
    | { type: "stop" };
export type Outcome = "done" | "limit" | "failed" | "stopped";
export type FinishCode =
    "step_limit" | "cost_limit" | "max_tokens" | "context_window" | "model_refused" | "model_error";
export type Command =
    | { type: "callModel"; answer: boolean }
    | { type: "checkCall"; call: Call }
    | { type: "finish"; status: Outcome; text: string; code?: FinishCode; detail?: string };
// `steps` counts every model call. With onLimit "answer", the last one is a closing summary.
export type Limits = { steps?: number; dollars?: number; onLimit?: "answer" | "stop" };

export function describeOutput(schema: Record<string, unknown>) {
    return (
        "Give your final answer as JSON only, with no other text, matching this JSON Schema: " +
        JSON.stringify(schema)
    );
}

export function addUsage(a: Usage, b: Usage): Usage {
    const reasoning = (a.reasoning ?? 0) + (b.reasoning ?? 0);
    return {
        input: a.input + b.input,
        output: a.output + b.output,
        cacheRead: (a.cacheRead ?? 0) + (b.cacheRead ?? 0),
        cacheWrite: (a.cacheWrite ?? 0) + (b.cacheWrite ?? 0),
        ...(reasoning ? { reasoning } : {}),
    };
}

// The level a model takes for the one asked: the nearest below it, or above when there is none
// below. Undefined when the model takes no effort setting.
export function roundEffort(levels: readonly Effort[], wanted: Effort): Effort | undefined {
    if (levels.includes(wanted)) return wanted;
    const at = EFFORTS.indexOf(wanted);
    const below = EFFORTS.slice(0, at)
        .reverse()
        .find((e) => levels.includes(e));
    return below ?? EFFORTS.slice(at + 1).find((e) => levels.includes(e));
}

const textOf = (content: Block[]) =>
    content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("");

export function exhausted(steps: number, cost: number, limits: Limits = {}) {
    if (cost >= (limits.dollars ?? Infinity)) return "cost_limit";
    if (steps >= (limits.steps ?? 20)) return "step_limit";
    return undefined;
}

export function step(
    previous: State,
    input: EngineInput,
    limits: Limits = {},
): { state: State; command: Command } {
    let state = previous;
    const finish = (status: Outcome, text = "", code?: FinishCode, detail?: string) => ({
        state,
        command: {
            type: "finish",
            status,
            text,
            ...(code ? { code } : {}),
            ...(detail ? { detail } : {}),
        } as const,
    });
    const max = limits.steps ?? 20;
    const spent = () => state.cost >= (limits.dollars ?? Infinity);
    // With onLimit "answer", the last allowed call closes the run once there is work to report.
    const closing = () => limits.onLimit !== "stop" && state.steps > 0 && state.steps >= max - 1;
    const next = (): { state: State; command: Command } => {
        const limit = exhausted(state.steps, state.cost, limits);
        if (limit) return finish("limit", "", limit);
        return { state, command: { type: "callModel", answer: closing() } };
    };
    if (input.type === "stop") return finish("stopped");
    if (input.type === "retry") {
        // After an empty reply the last message is the user's, so the note joins it.
        const last = state.messages.at(-1);
        const note = { type: "text" as const, text: input.text };
        state = {
            ...state,
            messages:
                last?.role === "user"
                    ? [
                          ...state.messages.slice(0, -1),
                          { ...last, content: [...last.content, note] },
                      ]
                    : [...state.messages, { role: "user", content: [note] }],
        };
        return next();
    }
    if (input.type === "modelDone") {
        const { usage, stop } = input.response;
        const answer = closing();
        // Empty text blocks are rejected when history is sent back, and an unfinished or
        // unrun call would leave history with a call that has no result.
        let content = input.response.content.filter((b) => b.type !== "text" || b.text !== "");
        if (stop !== "tool_use" && stop !== "pause_turn")
            content = content.filter((b) => b.type !== "tool_use");
        state = {
            ...state,
            steps: state.steps + 1,
            cost: state.cost + input.cost,
            usage: addUsage(state.usage, usage),
            // An empty reply isn't kept: the API refuses an empty assistant turn in history.
            messages:
                content.length && !input.fallback
                    ? [...state.messages, { role: "assistant", content }]
                    : state.messages,
            pending: [],
        };
        if (input.fallback) return next();
        const text = textOf(content);
        if (stop === "max_tokens" || stop === "context_window") return finish("limit", text, stop);
        if (stop === "refusal")
            return finish("failed", text, "model_refused", input.response.refusal?.category);
        if (stop === "pause_turn") return next();
        const calls = content.filter((b) => b.type === "tool_use");
        if (stop === "end_turn" && !calls.length)
            return finish(answer ? "limit" : "done", text, answer ? "step_limit" : undefined);
        if (answer) return finish("limit", text, "step_limit");
        if (stop !== "tool_use" || !calls.length)
            return finish("failed", text, "model_error", "Model ended without a tool call");
        if (new Set(calls.map((c) => c.id)).size !== calls.length)
            return finish("failed", text, "model_error", "Duplicate tool call ID");
        if (state.steps >= max) return finish("limit", "", "step_limit");
        if (spent()) return finish("limit", "", "cost_limit");
        state = { ...state, pending: calls };
    }
    if (input.type === "toolDone") {
        const current = state.pending[0];
        if (!current) throw new AgentkitError("internal", "A tool result arrived with no call");
        const results: Block[] = [
            ...state.results,
            {
                type: "tool_result",
                tool_use_id: current.id,
                content: input.output,
                is_error: input.error,
            },
        ];
        state = { ...state, pending: state.pending.slice(1), results };
        if (!state.pending.length)
            state = {
                ...state,
                results: [],
                messages: [...state.messages, { role: "user", content: results }],
            };
    }
    const call = state.pending[0];
    if (call) return { state, command: { type: "checkCall", call } };
    return next();
}

export function decide(call: Call, effect: Effect, rule: Level | Rule, policy: Policy) {
    if (policy.block?.includes(effect) || rule === "block") return { action: "block" } as const;
    const { askAbove, approvers } = typeof rule === "string" ? {} : rule;
    const level = typeof rule === "string" ? rule : askAbove || effect === "read" ? "allow" : "ask";
    const capped = Object.entries(askAbove ?? {}).some(([key, limit]) => {
        const amount = (call.input as Record<string, unknown> | null)?.[key];
        return (
            typeof amount !== "number" ||
            !Number.isFinite(amount) ||
            !Number.isFinite(limit) ||
            amount > limit
        );
    });
    if (level === "ask" || capped || policy.ask?.includes(effect))
        return { action: "ask", approvers } as const;
    return { action: "allow" } as const;
}
