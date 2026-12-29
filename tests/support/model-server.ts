import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setImmediate } from "node:timers/promises";

type Body = Record<string, unknown>;
export type Protocol = "anthropic" | "responses" | "gemini" | "chat";
export type Call = { id: string; name: string; input: Body };
export type Exchange = {
    prompt?: string;
    system?: string;
    tools?: string[];
    result?: { id: string; content?: unknown; error?: boolean };
    forbid?: string[];
    check?: (request: Body) => void;
    reply:
        | string
        | Call
        | { status: number; body?: Body }
        | { sse: string }
        | ((result: string) => Call | string);
    interrupt?: "truncate" | "disconnect" | "pause";
};

function object(value: unknown): Body {
    assert(value && typeof value === "object" && !Array.isArray(value), "Expected object");
    return value as Body;
}

function list(value: unknown): Body[] {
    assert(Array.isArray(value), "Expected list");
    return value.map(object);
}

type Conversation = { matches: (request: Body) => boolean; steps: Exchange[] };

function contains(value: unknown, text: string): boolean {
    if (typeof value === "string") {
        if (value.includes(text)) return true;
        if (!/^\s*(?:\{|\[|")/.test(value)) return false;
        let decoded: unknown;
        try {
            decoded = JSON.parse(value);
        } catch {
            return false;
        }
        return contains(decoded, text);
    }
    if (value && typeof value === "object")
        return Object.entries(value).some(
            ([key, item]) => key.includes(text) || contains(item, text),
        );
    return false;
}

function verifyTurn(protocol: Protocol, body: Body, step: Exchange, previous?: Call) {
    const gemini = protocol === "gemini",
        responses = protocol === "responses";
    const messages = list(gemini ? body.contents : responses ? body.input : body.messages);
    const last = messages.at(-1);
    assert(last, "Missing conversation");
    const system = gemini
        ? body.systemInstruction
        : responses
          ? body.instructions
          : protocol === "chat"
            ? messages.find((m) => m.role === "system")?.content
            : body.system;
    if (step.system) assert(contains(system, step.system), "Missing instructions");
    if (step.prompt) {
        assert.equal(last.role, "user");
        assert(contains(last, step.prompt), "Missing current user input");
    }
    for (const secret of step.forbid ?? []) {
        assert(!contains(body, secret), "Private field in provider request");
    }
    const tools = list(body.tools ?? []).flatMap((t) =>
        gemini ? list(t.functionDeclarations) : protocol === "chat" ? [object(t.function)] : [t],
    );
    if (step.tools)
        assert.deepEqual(tools.map((t) => t.name).sort(), [...step.tools].sort(), "Tool set");
    let reply = step.reply;
    if (step.result) {
        const { id, content, error = false } = step.result;
        const before = messages.at(-2);
        assert(before, "Missing tool call");
        let value: unknown;
        if (protocol === "anthropic") {
            assert.equal(before.role, "assistant");
            assert.equal(last.role, "user");
            const call = list(before.content).find((b) => b.type === "tool_use" && b.id === id);
            assert(call, "Missing original tool call");
            if (previous) {
                assert.equal(call.name, previous.name);
                assert.deepEqual(call.input, previous.input);
            }
            const result = list(last.content).find((b) => b.type === "tool_result");
            assert.equal(result?.tool_use_id, id, "Wrong tool result ID");
            assert.equal(result.is_error ?? false, error);
            value = result.content;
        } else if (responses) {
            assert.equal(before.type, "function_call");
            assert.equal(before.call_id, id);
            if (previous) {
                assert.equal(before.name, previous.name);
                assert.deepEqual(JSON.parse(String(before.arguments)), previous.input);
            }
            assert.equal(last.type, "function_call_output");
            assert.equal(last.call_id, id, "Wrong tool result ID");
            value = last.output;
        } else if (gemini) {
            assert.equal(before.role, "model");
            assert.equal(last.role, "user");
            const part = list(before.parts).find((p) => p.functionCall);
            assert.equal(part?.thoughtSignature, "signed-" + id);
            const call = object(part.functionCall);
            assert.equal(call.id, id);
            if (previous) {
                assert.equal(call.name, previous.name);
                assert.deepEqual(call.args, previous.input);
            }
            const result = object(list(last.parts)[0]?.functionResponse);
            assert.equal(result.id, id, "Wrong tool result ID");
            assert.equal(result.name, call.name);
            value = object(result.response)[error ? "error" : "result"];
        } else {
            assert.equal(before.role, "assistant");
            const call = list(before.tool_calls)[0];
            assert.equal(call?.id, id);
            if (previous) {
                const fn = object(call.function);
                assert.equal(fn.name, previous.name);
                assert.deepEqual(JSON.parse(String(fn.arguments)), previous.input);
            }
            assert.equal(last.role, "tool");
            assert.equal(last.tool_call_id, id, "Wrong tool result ID");
            value = last.content;
        }
        assert(typeof value === "string", "Missing tool result");
        if (typeof reply === "function") reply = reply(value);
        if (content !== undefined) {
            assert.deepEqual(
                typeof content === "string" ? value : JSON.parse(String(value)),
                content,
                "Tool result",
            );
        }
    }
    assert(typeof reply !== "function", "A generated reply needs a tool result");
    if (typeof reply !== "string" && "name" in reply) {
        const call = reply;
        const offered = tools.find((t) => t.name === call.name);
        assert(offered, "Undeclared tool " + call.name);
        const schema = object(
            offered.input_schema ?? offered.parameters ?? offered.parametersJsonSchema,
        );
        assert.equal(schema.type, "object");
        for (const key of Object.keys(call.input)) {
            assert(Object.hasOwn(object(schema.properties), key), "Missing tool field " + key);
        }
    }
    step.check?.(body);
    return reply;
}

function stream(protocol: Protocol, model: string, answer: string | Call, index: number) {
    const id = "msg_" + index;
    const call = typeof answer === "string" ? undefined : answer;
    const data = typeof answer === "string" ? answer : JSON.stringify(answer.input);
    const mid = Math.ceil(data.length / 2);
    const parts = [data.slice(0, mid), data.slice(mid)];
    const frames: string[] = [];
    function send(payload: Body, event?: string) {
        const prefix = event ? "event: " + event + "\r\n" : "";
        frames.push(prefix + "data: " + JSON.stringify(payload) + "\r\n\r\n");
    }
    if (protocol === "anthropic") {
        const event = (type: string, fields: Body = {}) => send({ type, ...fields }, type);
        event("message_start", {
            message: {
                type: "message",
                id,
                model,
                role: "assistant",
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 8, output_tokens: 0 },
            },
        });
        event("content_block_start", {
            index: 0,
            content_block: call
                ? { type: "tool_use", id: call.id, name: call.name, input: {} }
                : { type: "text", text: "" },
        });
        for (const piece of parts)
            event("content_block_delta", {
                index: 0,
                delta: call
                    ? { type: "input_json_delta", partial_json: piece }
                    : { type: "text_delta", text: piece },
            });
        event("content_block_stop", { index: 0 });
        event("message_delta", {
            delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null },
            usage: { output_tokens: 5 },
        });
        event("message_stop");
    } else if (protocol === "responses") {
        const event = (type: string, fields: Body) =>
            send({ type, sequence_number: frames.length, ...fields }, type);
        const base = { id: "resp_" + index, object: "response", model };
        event("response.created", { response: { ...base, status: "in_progress", output: [] } });
        const item = call
            ? {
                  type: "function_call",
                  id: "fc_" + index,
                  call_id: call.id,
                  name: call.name,
                  arguments: data,
              }
            : {
                  type: "message",
                  id,
                  role: "assistant",
                  content: [{ type: "output_text", text: data, annotations: [] }],
              };
        event("response.output_item.added", {
            output_index: 0,
            item: {
                ...item,
                status: "in_progress",
                ...(call ? { arguments: "" } : { content: [] }),
            },
        });
        if (!call)
            event("response.content_part.added", {
                item_id: id,
                output_index: 0,
                content_index: 0,
                part: { type: "output_text", text: "", annotations: [] },
            });
        for (const delta of parts)
            event(call ? "response.function_call_arguments.delta" : "response.output_text.delta", {
                item_id: item.id,
                output_index: 0,
                ...(call ? {} : { content_index: 0 }),
                delta,
            });
        if (call) {
            event("response.function_call_arguments.done", {
                item_id: item.id,
                output_index: 0,
                arguments: data,
            });
        } else {
            const part = { item_id: item.id, output_index: 0, content_index: 0 };
            event("response.output_text.done", { ...part, text: data });
            event("response.content_part.done", {
                ...part,
                part: { type: "output_text", text: data, annotations: [] },
            });
        }
        const done = { ...item, status: "completed" };
        event("response.output_item.done", { output_index: 0, item: done });
        event("response.completed", {
            response: {
                ...base,
                status: "completed",
                output: [done],
                usage: { input_tokens: 8, output_tokens: 5, total_tokens: 13 },
            },
        });
    } else if (protocol === "gemini") {
        const chunks = call
            ? [
                  {
                      functionCall: { id: call.id, name: call.name, args: call.input },
                      thoughtSignature: "signed-" + call.id,
                  },
              ]
            : parts.map((text) => ({ text }));
        for (const part of chunks) {
            const end = part === chunks.at(-1);
            send({
                candidates: [
                    {
                        index: 0,
                        content: { role: "model", parts: [part] },
                        ...(end ? { finishReason: "STOP" } : {}),
                    },
                ],
                ...(end
                    ? {
                          usageMetadata: {
                              promptTokenCount: 8,
                              candidatesTokenCount: 5,
                              totalTokenCount: 13,
                          },
                      }
                    : {}),
            });
        }
    } else {
        const base = { id, object: "chat.completion.chunk", model, created: 1700000000 };
        for (const [i, piece] of parts.entries()) {
            const delta = call
                ? {
                      tool_calls: [
                          {
                              index: 0,
                              ...(i === 0 ? { id: call.id, type: "function" } : {}),
                              function: {
                                  ...(i === 0 ? { name: call.name } : {}),
                                  arguments: piece,
                              },
                          },
                      ],
                  }
                : { content: piece };
            send({
                ...base,
                choices: [
                    {
                        index: 0,
                        delta: { ...(i === 0 ? { role: "assistant" } : {}), ...delta },
                        finish_reason: null,
                    },
                ],
            });
        }
        send({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }],
        });
        send({
            ...base,
            choices: [],
            usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
        });
        frames.push("data: [DONE]\r\n\r\n");
    }
    return frames;
}

export async function modelServer(
    protocol: Protocol,
    model: string,
    script: Exchange[] | { conversations: Conversation[] },
    anonymous = false,
) {
    const key = "local-" + crypto.randomUUID();
    const path = {
        anthropic: "/v1/messages",
        responses: "/v1/responses",
        chat: "/v1/chat/completions",
        gemini: "/v1beta/models/" + encodeURIComponent(model) + ":streamGenerateContent?alt=sse",
    }[protocol];
    const requests: Body[] = [];
    const failures: Error[] = [];
    const signals = new EventEmitter();
    const conversations = (
        Array.isArray(script) ? [{ matches: () => true, steps: script }] : script.conversations
    ).map((plan) => ({ ...plan, index: 0, calls: new Map<string, Call>() }));
    let pending = 0;
    async function serve(req: IncomingMessage, res: ServerResponse) {
        assert.equal(req.method, "POST");
        assert.equal(req.url, path);
        assert.match(req.headers["content-type"] ?? "", /^application\/json/);
        const auth =
            protocol === "gemini" ? req.headers["x-goog-api-key"] : req.headers.authorization;
        const expected = anonymous ? undefined : protocol === "gemini" ? key : "Bearer " + key;
        assert(auth === expected, "Incorrect credentials");
        if (protocol === "anthropic") assert.equal(req.headers["anthropic-version"], "2026-10-21");
        req.setEncoding("utf8");
        let text = "";
        for await (const chunk of req) text += chunk;
        const body = object(JSON.parse(text));
        if (protocol !== "gemini") {
            assert.equal(body.model, model);
            assert.equal(body.stream, true);
        }
        requests.push(body);
        const matching = conversations.filter((c) => c.matches(body));
        assert.equal(matching.length, 1, "Expected exactly one matching conversation");
        const conversation = matching[0]!;
        const step = conversation.steps[conversation.index++];
        assert(step, "Unexpected extra model call");
        const previous = step.result && conversation.calls.get(step.result.id);
        if (step.result && conversation.calls.size) assert(previous, "Unexpected call correlation");
        const reply = verifyTurn(protocol, body, step, previous);
        if (!step.interrupt && !(typeof reply === "object" && "status" in reply)) {
            if (step.result) conversation.calls.delete(step.result.id);
            if (typeof reply === "object" && "name" in reply)
                conversation.calls.set(reply.id, reply);
        }
        if (typeof reply !== "string" && "status" in reply) {
            const status = reply.status;
            res.writeHead(status, { "content-type": "application/json", "retry-after": "0" });
            const message = status === 429 ? "Rate limit" : "Invalid request";
            res.end(
                JSON.stringify(
                    reply.body ?? {
                        type: "error",
                        error: {
                            type: status === 429 ? "rate_limit_error" : "invalid_request_error",
                            message,
                            code: status,
                        },
                    },
                ),
            );
            return;
        }
        const frames =
            typeof reply === "object" && "sse" in reply
                ? [reply.sse]
                : stream(protocol, model, reply, requests.length);
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const chunk = Buffer.from(
            step.interrupt
                ? frames.slice(0, protocol === "gemini" ? 1 : protocol === "chat" ? 1 : 3).join("")
                : frames.join(""),
        );
        const unicode = chunk.findIndex((c) => c > 191);
        const boundary = chunk.indexOf("\r\n\r\n");
        const cuts = [boundary + 1, unicode + 1, Math.floor(chunk.length / 2)]
            .filter((n) => n > 0)
            .sort((a, b) => a - b);
        let start = 0;
        for (const end of cuts) {
            res.write(chunk.subarray(start, end));
            await setImmediate();
            start = end;
        }
        res.write(chunk.subarray(start));
        if (step.interrupt === "pause") {
            res.once("close", () => signals.emit("disconnected"));
            signals.emit("paused");
        } else if (step.interrupt === "disconnect") {
            await setImmediate();
            res.destroy();
        } else res.end();
    }
    const server = createServer((req, res) => {
        pending++;
        res.on("close", () => pending--);
        serve(req, res).catch((cause: unknown) => {
            failures.push(
                new Error(protocol + " request " + (requests.length || 1) + ": " + String(cause), {
                    cause,
                }),
            );
            if (res.headersSent) res.destroy();
            else res.writeHead(400).end("Unexpected request");
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address !== "string");
    const origin = "http://127.0.0.1:" + address.port;
    const baseURL =
        protocol === "anthropic" ? origin : origin + (protocol === "gemini" ? "/v1beta" : "/v1");
    async function close() {
        const unfinished = pending;
        if (server.listening) {
            const closed = once(server, "close");
            server.close();
            server.closeAllConnections();
            await closed;
        }
        if (failures[0]) throw failures[0];
        for (const c of conversations)
            assert.equal(c.index, c.steps.length, protocol + " unused exchanges");
        assert.equal(unfinished, 0, "Unfinished model streams");
    }
    return {
        origin,
        baseURL,
        path,
        apiKey: key,
        requests,
        paused: once(signals, "paused"),
        disconnected: once(signals, "disconnected"),
        close,
    };
}
