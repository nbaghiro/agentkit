import type {
    Block,
    Capabilities,
    Message,
    ModelChunk,
    ModelProvider,
    ModelRequest,
    Stop,
    Usage,
} from "./core/engine.ts";
import { AgentkitError, ModelError } from "./core/errors.ts";
import {
    channel as checkChannel,
    type Channel,
    type Outbound,
    type Place,
} from "./channels/channel.ts";
import { render, type Part } from "./channels/outbound.ts";
import { BUILT_INS, allowed, within } from "./channels/widgets.ts";

// A full reply. `fail` streams the text first and then throws, like a dropped connection.
export type Reply = {
    content: string | Block[];
    stop?: Stop;
    usage?: Usage;
    refusal?: { category?: string; explanation?: string };
    fail?: Error;
};
export type Script =
    string | Block[] | Error | Reply | ((request: ModelRequest) => string | Block[] | Reply);
export function scriptedModel(
    script: Script[],
    usage: Usage = { input: 1, output: 1 },
    options: {
        id?: string;
        // Dollars for a call's usage. Default 0.
        price?: (usage: Usage) => number;
        capabilities?: Partial<Capabilities>;
    } = {},
): ModelProvider & { requests: ModelRequest[] } {
    const requests: ModelRequest[] = [];
    const price = options.price ?? (() => 0);
    return {
        id: options.id ?? "scripted",
        requests,
        ...(options.capabilities ? { capabilities: options.capabilities } : {}),
        async *stream(request, signal): AsyncGenerator<ModelChunk> {
            signal.throwIfAborted();
            const entry = script[requests.length];
            requests.push(structuredClone(request));
            if (entry === undefined) throw new AgentkitError("internal", "Script exhausted");
            if (entry instanceof Error) throw entry;
            const value = typeof entry === "function" ? entry(request) : entry;
            const reply: Reply =
                typeof value === "string" || Array.isArray(value) ? { content: value } : value;
            const content: Block[] =
                typeof reply.content === "string"
                    ? [{ type: "text", text: reply.content }]
                    : reply.content;
            for (const b of content) if (b.type === "text") yield { type: "text", delta: b.text };
            if (reply.fail) throw reply.fail;
            yield {
                type: "done",
                content,
                stop:
                    reply.stop ??
                    (content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn"),
                usage: reply.usage ?? usage,
                cost: price(reply.usage ?? usage),
                ...(reply.refusal ? { refusal: reply.refusal } : {}),
            };
        },
    };
}
export function toolCall(name: string, input: unknown, id = "tool_1"): Block {
    return { type: "tool_use", name, input, id };
}

// The provider conformance suite. Each scenario names what the fake behind `make` should do;
// `sent` returns each request body the provider sent, as text.
export type Scenario =
    /** Streams a text answer, then stops. */
    | "text"
    /** Calls the tool "lookup" once, then answers on the next call. */
    | "tool_call"
    /** Calls "lookup" twice in one turn. */
    | "tool_calls"
    /** Answers in text when tools can't be called. */
    | "closing"
    /** Answers with JSON {"answer": "<text>"}. */
    | "output"
    /** Declines to answer. */
    | "refusal"
    /** Stops at the output token limit. */
    | "max_tokens"
    /** Reports that the conversation filled the context. */
    | "context_window"
    /** Fails in a way worth retrying, such as an overload. */
    | "retryable"
    /** Fails in a way not worth retrying, such as a bad key. */
    | "fatal"
    /** Waits until the signal aborts. */
    | "abort"
    /** Thinks and calls "lookup", with "OWN-SIGNATURE" inside its reasoning data, then answers. */
    | "replay"
    /** As "replay": the second call sends the first reply back as if another model of the same
     * provider wrote it. */
    | "sibling"
    /** Streams part of an answer, then the connection fails. */
    | "dropped"
    /** Streams part of an answer, then closes the stream cleanly without finishing. */
    | "unfinished";
export type ContractCase = { name: string; scenario: Scenario; run(): Promise<void> };
export type ContractTarget = { provider: ModelProvider; sent: () => string[] };

const LOOKUP = {
    name: "lookup",
    description: "Look up an order",
    input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
};
const ASK: ModelRequest = {
    system: "Be brief.",
    messages: [{ role: "user", content: [{ type: "text", text: "Where is order 42?" }] }],
    tools: [LOOKUP],
    toolChoice: "auto",
    cache: true,
    cacheKey: "contract",
};
type Done = Extract<ModelChunk, { type: "done" }>;

function fail(name: string, message: string): never {
    throw new AgentkitError("internal", `Provider contract, ${name}: ${message}`);
}
async function call(
    name: string,
    provider: ModelProvider,
    request: ModelRequest,
    signal?: AbortSignal,
) {
    const deltas: ModelChunk[] = [];
    let done: Done | undefined;
    for await (const chunk of provider.stream(request, signal ?? new AbortController().signal)) {
        if (done) fail(name, "a chunk arrived after done");
        if (chunk.type === "done") done = chunk;
        else deltas.push(chunk);
    }
    if (!done) return fail(name, "the stream ended without done");
    for (const [key, value] of Object.entries(done.usage))
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
            fail(name, `usage.${key} is ${String(value)}`);
    if (!Number.isFinite(done.cost) || done.cost < 0) fail(name, `cost is ${String(done.cost)}`);
    return { done, deltas };
}
async function failure(name: string, provider: ModelProvider, request: ModelRequest) {
    try {
        await call(name, provider, request);
    } catch (error) {
        if (error instanceof ModelError) return error;
        return fail(
            name,
            `threw ${error instanceof Error ? error.name : typeof error}, not a ModelError`,
        );
    }
    return fail(name, "expected a ModelError");
}
const textOf = (content: Block[]) =>
    content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("");
const callsOf = (content: Block[]) => content.filter((b) => b.type === "tool_use");
function answered(name: string, done: Done) {
    if (done.stop !== "end_turn") fail(name, `stopped with ${done.stop}, not end_turn`);
    if (callsOf(done.content).length) fail(name, "called a tool");
    if (!textOf(done.content)) fail(name, "answered with no text");
}
function resultsFor(calls: Block[]): Block[] {
    return calls.flatMap((c) =>
        c.type === "tool_use"
            ? [{ type: "tool_result", tool_use_id: c.id, content: "RESULT-42", is_error: false }]
            : [],
    );
}

/**
 * Cases every model provider should pass. Run each with your test runner:
 * `for (const c of providerContract({ make })) it(c.name, c.run)`. `make` returns a provider
 * wired to a fake server for the scenario, and the request bodies it sent. Leave out scenarios
 * the provider can't produce with `skip`.
 */
export function providerContract(options: {
    make(scenario: Scenario): ContractTarget;
    skip?: Scenario[];
}): ContractCase[] {
    const cases: Record<Scenario, [string, (t: ContractTarget, name: string) => Promise<void>]> = {
        text: [
            "streams text, then done with usage and cost",
            async ({ provider }, name) => {
                const { done, deltas } = await call(name, provider, ASK);
                answered(name, done);
                const streamed = deltas.map((d) => (d.type === "text" ? d.delta : "")).join("");
                if (streamed !== textOf(done.content))
                    fail(name, "the streamed text differs from done's text");
            },
        ],
        tool_call: [
            "calls a tool and reads its result on the next call",
            async ({ provider, sent }, name) => {
                const first = await call(name, provider, ASK);
                const calls = callsOf(first.done.content);
                const only = calls[0];
                if (
                    first.done.stop !== "tool_use" ||
                    calls.length !== 1 ||
                    only?.type !== "tool_use"
                )
                    return fail(name, "expected one tool call and a tool_use stop");
                if (only.name !== "lookup" || !only.id) fail(name, "the call has no id or name");
                if (typeof only.input !== "object" || only.input === null)
                    fail(name, "the call's input isn't an object");
                const second = await call(name, provider, {
                    ...ASK,
                    messages: [
                        ...ASK.messages,
                        { role: "assistant", content: first.done.content },
                        { role: "user", content: resultsFor(calls) },
                    ],
                });
                answered(name, second.done);
                if (!sent()[1]?.includes("RESULT-42")) fail(name, "the tool result wasn't sent");
            },
        ],
        tool_calls: [
            "calls two tools in one turn",
            async ({ provider }, name) => {
                const { done } = await call(name, provider, ASK);
                const ids = callsOf(done.content).map((c) => (c.type === "tool_use" ? c.id : ""));
                if (done.stop !== "tool_use" || ids.length !== 2 || new Set(ids).size !== 2)
                    fail(name, "expected two tool calls with different ids");
            },
        ],
        closing: [
            "answers in text on the closing call, with tools still defined",
            async ({ provider }, name) => {
                const { done } = await call(name, provider, { ...ASK, toolChoice: "none" });
                answered(name, done);
            },
        ],
        output: [
            "answers with JSON for an output schema",
            async ({ provider, sent }, name) => {
                const { done } = await call(name, provider, {
                    ...ASK,
                    tools: [],
                    output: {
                        type: "object",
                        properties: { answer: { type: "string" } },
                        required: ["answer"],
                        additionalProperties: false,
                    },
                });
                answered(name, done);
                let parsed: unknown;
                try {
                    parsed = JSON.parse(textOf(done.content));
                } catch {
                    fail(name, "the answer isn't JSON");
                }
                if (typeof (parsed as { answer?: unknown } | null)?.answer !== "string")
                    fail(name, "the answer has no answer field");
                if (!sent()[0]?.includes("\"answer\"")) fail(name, "the schema wasn't sent");
            },
        ],
        refusal: [
            "reports a refusal as the refusal stop or a model_refused error",
            async ({ provider }, name) => {
                try {
                    const { done } = await call(name, provider, ASK);
                    if (done.stop !== "refusal") fail(name, `stopped with ${done.stop}`);
                } catch (error) {
                    if (!(error instanceof ModelError) || error.code !== "model_refused")
                        throw error;
                }
            },
        ],
        max_tokens: [
            "maps the output limit to max_tokens",
            async ({ provider }, name) => {
                const { done } = await call(name, provider, ASK);
                if (done.stop !== "max_tokens") fail(name, `stopped with ${done.stop}`);
            },
        ],
        context_window: [
            "reports a full context as the context_window stop or error",
            async ({ provider }, name) => {
                try {
                    const { done } = await call(name, provider, ASK);
                    if (done.stop !== "context_window") fail(name, `stopped with ${done.stop}`);
                } catch (error) {
                    if (!(error instanceof ModelError) || error.code !== "context_window")
                        throw error;
                    if (error.retryable) fail(name, "a full context isn't worth retrying");
                }
            },
        ],
        retryable: [
            "marks an overload as retryable",
            async ({ provider }, name) => {
                const error = await failure(name, provider, ASK);
                if (!error.retryable || error.code !== "model_error")
                    fail(name, "expected a retryable model_error");
            },
        ],
        fatal: [
            "marks a bad request as not retryable",
            async ({ provider }, name) => {
                const error = await failure(name, provider, ASK);
                if (error.retryable) fail(name, "expected retryable to be false");
            },
        ],
        abort: [
            "stops when the signal aborts",
            async ({ provider }, name) => {
                const controller = new AbortController();
                const pending = call(name, provider, ASK, controller.signal);
                setTimeout(() => controller.abort(new Error("stopped")), 10);
                const outcome = await pending.then(
                    () => "finished",
                    () => "aborted",
                );
                if (outcome !== "aborted") fail(name, "the stream finished after the abort");
            },
        ],
        sibling: [
            "takes a turn written by another model of the same provider",
            async ({ provider }, name) => {
                const first = await call(name, provider, ASK);
                const calls = callsOf(first.done.content);
                const other = provider.id + "-sibling";
                const moved = first.done.content.map((b) =>
                    "origin" in b && b.origin ? { ...b, origin: other } : b,
                );
                const second = await call(name, provider, {
                    ...ASK,
                    messages: [
                        ...ASK.messages,
                        { role: "assistant", content: moved },
                        { role: "user", content: resultsFor(calls) },
                    ],
                });
                answered(name, second.done);
            },
        ],
        dropped: [
            "reports a stream cut partway as a retryable model_error",
            async ({ provider }, name) => {
                const error = await failure(name, provider, ASK);
                if (!error.retryable || error.code !== "model_error")
                    fail(name, "expected a retryable model_error");
            },
        ],
        unfinished: [
            "takes a stream that closes before it finishes as a retryable error, not an answer",
            async ({ provider }, name) => {
                const error = await failure(name, provider, ASK);
                if (!error.retryable || error.code !== "model_error")
                    fail(name, "expected a retryable model_error");
            },
        ],
        replay: [
            "sends back its own reasoning, drops other providers' and maps foreign tool ids",
            async ({ provider, sent }, name) => {
                const first = await call(name, provider, ASK);
                const calls = callsOf(first.done.content);
                if (
                    !first.done.content.some(
                        (b) => b.type === "thinking" || b.type === "redacted_thinking",
                    )
                )
                    fail(name, "the reply has no reasoning to send back");
                const foreign: Message[] = [
                    {
                        role: "assistant",
                        content: [
                            {
                                type: "thinking",
                                thinking: "FOREIGN-THOUGHT",
                                signature: "FOREIGN-SIGNATURE",
                                origin: "other:model",
                            },
                            {
                                type: "tool_use",
                                id: "foreign.call/1",
                                name: "lookup",
                                input: { id: "7" },
                            },
                        ],
                    },
                    {
                        role: "user",
                        content: [
                            {
                                type: "tool_result",
                                tool_use_id: "foreign.call/1",
                                content: "earlier",
                                is_error: false,
                            },
                            { type: "text", text: "And order 42?" },
                        ],
                    },
                ];
                const second = await call(name, provider, {
                    ...ASK,
                    messages: [
                        ...ASK.messages,
                        ...foreign,
                        { role: "assistant", content: first.done.content },
                        { role: "user", content: resultsFor(calls) },
                    ],
                });
                answered(name, second.done);
                const body = sent()[1] ?? "";
                if (!body.includes("OWN-SIGNATURE"))
                    fail(name, "its own reasoning wasn't sent back");
                if (body.includes("FOREIGN-SIGNATURE") || body.includes("FOREIGN-THOUGHT"))
                    fail(name, "another provider's reasoning was sent");
                if (body.includes("foreign.call/1")) fail(name, "a foreign tool id wasn't mapped");
            },
        ],
    };
    return (Object.entries(cases) as [Scenario, (typeof cases)[Scenario]][])
        .filter(([scenario]) => !options.skip?.includes(scenario))
        .map(([scenario, [name, check]]) => ({
            name,
            scenario,
            run: () => check(options.make(scenario), name),
        }));
}

/** A channel wired to a fake of its platform, for `channelContract`. */
export type ChannelFixture<P extends Place = Place> = {
    /** The channel under test, talking to the fake. */
    channel: Channel<P>;
    /** Where the fake's person talks, as the channel's place. */
    place: P;
    /** A signed request in which the person sends `text`, with the platform's event id `id`. Synchronous. */
    message(text: string, id: string): Request;
    /** The same kind of request with a signature the channel must refuse. */
    forged(text: string): Request;
    /** The text of each message the fake received, in order. May be async. */
    received(): string[] | Promise<string[]>;
};
export type ChannelCase = { name: string; run(): Promise<void> };
function failChannel(name: string, message: string): never {
    throw new AgentkitError("internal", `Channel contract, ${name}: ${message}`);
}
const SAMPLE_WAIT = {
    wait: "wait_1",
    agent: "helper",
    tool: "post",
    effect: "send",
    expires: "2030-01-01T00:00:00.000Z",
    title: "helper needs approval",
    summary: "helper wants to use post.",
    input: "{ \"order\": 42 }",
    answer: "Reply YES to approve or NO to decline.",
    question: "Which size?",
    prompt: "Which size?",
    options: [
        { label: "Small", value: "S" },
        { label: "Large", value: "L" },
    ],
    status: "approved",
    outcome: "Approved.",
};
/**
 * Cases every channel should pass, as the built-in Slack and Linq channels do. Run each with your
 * test runner: `for (const c of channelContract({ make })) it(c.name, c.run)`. `make` returns a
 * fresh channel and fake for each case.
 */
export function channelContract<P extends Place>(options: {
    make(): ChannelFixture<P> | Promise<ChannelFixture<P>>;
}): ChannelCase[] {
    const outbound = (fx: ChannelFixture<P>, parts: Part[], key: string): Outbound => ({
        key,
        channel: fx.channel.name,
        kind: parts.some((p) => p.type === "widget") ? "widget" : "reply",
        thread: fx.channel.name + ":" + fx.channel.thread(fx.place),
        audience: "private",
        agent: "helper",
        ...render(parts, {
            channel: fx.channel,
            widgets: new Map(),
            audience: "private",
            log: (message) => failChannel(fx.channel.name, message),
        }),
    });
    const ctx = (key: string) => ({
        key,
        scope: { workspace: "w", user: "maya" },
        signal: AbortSignal.timeout(10_000),
        optedOut: false,
        retry: false,
    });
    const cases: [string, (fx: ChannelFixture<P>) => Promise<void>][] = [
        [
            "describes itself completely",
            async (fx) => {
                checkChannel(fx.channel);
            },
        ],
        [
            "refuses a forged signature",
            async (fx) => {
                const request = fx.forged("hello");
                if (await fx.channel.verify(request, await request.text()))
                    failChannel(fx.channel.name, "a forged request was verified");
            },
        ],
        [
            "reads a person's message with its place and a stable thread",
            async (fx) => {
                const request = fx.message("hello there", "evt_1");
                const body = await request.clone().text();
                if (!(await fx.channel.verify(request, body)))
                    failChannel(fx.channel.name, "a signed request was refused");
                const events = await fx.channel.parse(request, body);
                const message = Array.isArray(events)
                    ? events.find((e) => e.type === "message")
                    : undefined;
                if (!message || message.type !== "message")
                    return failChannel(fx.channel.name, "no message was read");
                if (message.text !== "hello there")
                    failChannel(fx.channel.name, "the text changed");
                if (fx.channel.thread(message.place) !== fx.channel.thread(fx.place))
                    failChannel(fx.channel.name, "the message's thread isn't the fixture's");
                if (!message.id || !message.sender)
                    failChannel(fx.channel.name, "no event id or sender");
            },
        ],
        [
            "sends text and says what it sent",
            async (fx) => {
                const sent = await fx.channel.send(
                    outbound(fx, [{ type: "text", text: "Order 42 has shipped." }], "k1"),
                    fx.place,
                    ctx("k1"),
                );
                if (!sent.ids.length) failChannel(fx.channel.name, "send returned no ids");
                const received = await fx.received();
                if (!received.some((t) => t.includes("Order 42 has shipped.")))
                    failChannel(fx.channel.name, "the platform didn't get the text");
            },
        ],
        [
            "draws every built-in widget with only the widget's own actions",
            async (fx) => {
                for (const name of Object.keys(BUILT_INS)) {
                    const message = outbound(
                        fx,
                        [{ type: "widget", name, data: SAMPLE_WAIT, id: "wait_1" }],
                        "w_" + name,
                    );
                    if (!message.text.trim()) failChannel(fx.channel.name, `${name} has no text`);
                    const permitted = allowed(name, SAMPLE_WAIT, BUILT_INS[name]?.layout);
                    for (const p of message.parts) {
                        if (p.type !== "native") continue;
                        if (!fx.channel.actions)
                            failChannel(
                                fx.channel.name,
                                "draws native widgets but has no actions() to check them",
                            );
                        if (!within(fx.channel.actions(p.native), permitted))
                            failChannel(
                                fx.channel.name,
                                `${name} carries an action it doesn't allow`,
                            );
                    }
                    await fx.channel.send(message, fx.place, ctx("w_" + name));
                }
                if ((await fx.received()).length < Object.keys(BUILT_INS).length)
                    failChannel(fx.channel.name, "not every widget reached the platform");
            },
        ],
    ];
    return cases.map(([name, check]) => ({
        name,
        run: async () => check(await options.make()),
    }));
}
