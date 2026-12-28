import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import {
    AgentkitError,
    agent,
    createRuntime,
    tool,
    type ModelProvider,
    type Runtime,
    type RuntimeConfig,
} from "./runtime.ts";
import { handler } from "./channels/channels.ts";
import { toolCall } from "./testing.ts";

export function demo(
    options: Pick<
        RuntimeConfig,
        "deliver" | "store" | "channels" | "renderers" | "beforeSend"
    > = {},
) {
    const input = {
        "~standard": {
            jsonSchema: {
                input: () => ({
                    type: "object",
                    properties: { order: { type: "number" } },
                    required: ["order"],
                }),
            },
            validate(value: unknown) {
                return typeof value === "object" &&
                    value &&
                    "order" in value &&
                    typeof value.order === "number"
                    ? { value: { order: value.order } }
                    : { issues: ["Missing order"] };
            },
        },
    };
    const lookup = tool({
        name: "lookup",
        input,
        description: "Check order",
        effect: "read",
        async run({ order }) {
            return { order, status: "shipped" };
        },
    });
    const posts = new Map<string, number>();
    const post = tool({
        name: "post",
        description: "Post order status",
        input,
        effect: "send",
        async run({ order }, ctx) {
            posts.set(ctx.callId, order);
            return { order, receipt: posts.size };
        },
    });
    const model: ModelProvider = {
        id: "local-orders",
        async *stream({ messages }) {
            const last = messages.at(-1)?.content[0];
            if (!last) throw new AgentkitError("invalid_input", "Expected a message");
            const order = messages.flatMap((m) => m.content).findLast((b) => b.type === "text");
            const id = Number(order?.type === "text" ? (order.text.match(/\d+/)?.[0] ?? 42) : 42);
            const call =
                last.type === "text"
                    ? "lookup"
                    : last.type === "tool_result" && last.tool_use_id === "lookup"
                      ? "post"
                      : undefined;
            const answer =
                last.type === "tool_result" && last.is_error
                    ? "Update declined. Nothing was posted."
                    : "Order " + id + " has shipped. Update posted.";
            if (!call) yield { type: "text", delta: answer };
            yield {
                type: "done",
                cost: 0,
                stop: call ? "tool_use" : "end_turn",
                content: call
                    ? [toolCall(call, { order: id }, call)]
                    : [{ type: "text", text: answer }],
                usage: { input: 1, output: 1 },
            };
        },
    };
    const orders = agent({
        name: "orders",
        instructions: "Check the order and request approval before posting.",
        model,
        tools: [lookup, post],
    });
    return {
        runtime: createRuntime({ ...options, agents: [orders], tracePrompts: true }),
        agent: orders.name,
    };
}

export async function playground({
    runtime,
    agent,
    port = 0,
}: {
    runtime: Runtime;
    agent: string;
    port?: number;
}) {
    const identify = async (request: Request) => {
        const user = request.headers.get("x-speaker");
        return user === "Maya" || user === "Lee" ? { workspace: "playground", user } : null;
    };
    const handle = handler(runtime, "web", { agent, identify, trace: true });
    async function serve(req: IncomingMessage, res: ServerResponse) {
        if (
            req.headers.host !== origin.slice(7) ||
            (req.headers.origin && req.headers.origin !== origin)
        ) {
            res.writeHead(403).end();
            return;
        }
        if (req.url === "/" && req.method === "GET") {
            res.writeHead(200, {
                "content-type": "text/html; charset=utf-8",
                "content-security-policy":
                    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
            }).end(page);
            return;
        }
        try {
            let body = "";
            for await (const chunk of req) {
                body += chunk;
                if (body.length > 65536) throw new AgentkitError("invalid_input", "Too large");
            }
            const request = new Request(origin + req.url, {
                method: req.method ?? "GET",
                headers: {
                    "x-speaker": String(req.headers["x-speaker"] ?? ""),
                    "content-type": String(req.headers["content-type"] ?? ""),
                },
                ...(body ? { body } : {}),
            });
            const scope = await identify(request);
            if (scope && req.url === "/state") {
                const client = runtime.for(scope);
                const runs = await client.runs.list();
                res.writeHead(200, {
                    "content-type": "application/json",
                    "cache-control": "no-store",
                }).end(
                    JSON.stringify({
                        agent,
                        // The web chat keeps the browser's "demo" thread as "web:demo".
                        messages: await client.threads.messages("web:demo"),
                        waits: await client.waits.list(),
                        runs,
                    }),
                );
                return;
            }
            const response = await handle(request);
            res.writeHead(response.status, Object.fromEntries(response.headers)).end(
                await response.text(),
            );
        } catch {
            res.writeHead(400).end();
        }
    }
    const server = createServer((req, res) => {
        serve(req, res).catch(() => res.destroy());
    });
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    return { origin, server };
}

const page = String.raw`
<!doctype html>
<html lang="en">
    <meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>Agentkit Playground</title>
    <style>
        * {
            box-sizing: border-box;
        }
        body {
            margin: 0;
            background: #f6f6f1;
            color: #1c302e;
            font:
                15px/1.5 system-ui,
                sans-serif;
        }
        button,
        select,
        input {
            font: inherit;
            color: inherit;
            border: 1px solid #d2dbd6;
            border-radius: 9px;
            background: white;
            padding: 9px 14px;
            cursor: pointer;
        }
        button:hover,
        select:hover {
            border-color: #11806f;
        }
        strong {
            font-weight: 620;
        }
        header,
        section,
        form,
        .row {
            display: flex;
            align-items: center;
            gap: 12px;
        }
        header {
            background: white;
            padding: 18px 5vw;
            border-bottom: 1px solid #dce2dd;
        }
        header strong {
            font-size: 19px;
            letter-spacing: -0.7px;
        }
        header span {
            color: #61716d;
        }
        header label {
            margin-left: auto;
        }
        .mark {
            background: #163d38;
            color: #8de8bf;
            border-radius: 10px;
            width: 36px;
            height: 36px;
            display: grid;
            place-items: center;
            font: 700 20px monospace;
        }
        main {
            width: min(1190px, 92%);
            margin: 5vh auto;
        }
        h1 {
            margin: 0;
            font-size: clamp(24px, 3vw, 34px);
            letter-spacing: -1.3px;
        }
        p {
            margin: 6px 0 24px;
            color: #5e706d;
        }
        article {
            display: grid;
            grid-template-columns: 1.35fr 1fr;
            gap: 20px;
        }
        section {
            min-width: 0;
            flex-direction: column;
            align-items: stretch;
            border: 1px solid #dce2dd;
            border-radius: 17px;
            background: #fff;
            overflow: hidden;
            gap: 0;
            height: clamp(470px, 66vh, 810px);
        }
        .row {
            padding: 16px 20px;
            border-bottom: 1px solid #e7ece9;
            min-height: 70px;
        }
        .row select {
            margin-left: auto;
            max-width: 63%;
            font-size: 13px;
        }
        .row small {
            margin-left: auto;
            border-radius: 18px;
            background: #def6e9;
            color: #196348;
            padding: 4px 10px;
        }
        #chat,
        #trace {
            flex: 1;
            overflow: auto;
            padding: 22px;
            overflow-wrap: anywhere;
        }
        .bubble {
            width: fit-content;
            max-width: 90%;
            padding: 12px 16px;
            background: #edf2ef;
            border-radius: 14px 14px 14px 2px;
            margin: 0 0 18px;
            white-space: pre-wrap;
        }
        .mine {
            margin-left: auto;
            border-radius: 14px 14px 2px;
            background: #173f39;
            color: white;
        }
        form {
            border-top: 1px solid #e7ece9;
            padding: 16px;
        }
        input {
            width: 0;
            flex: 1;
            cursor: text;
        }
        .primary {
            background: #156956;
            color: white;
            border-color: transparent;
            font-weight: 600;
        }
        #waits {
            max-height: 40%;
            overflow: auto;
        }
        .gate {
            margin: 0 18px 14px;
            background: #fff8e6;
            border-radius: 12px;
            padding: 16px;
            border: 1px solid #ecdfb8;
        }
        .gate button {
            margin-right: 8px;
        }
        pre {
            white-space: pre-wrap;
            overflow-wrap: anywhere;
            font-size: 13px;
        }
        details {
            padding: 12px 4px;
            border-bottom: 1px solid #edf0ee;
        }
        summary {
            cursor: pointer;
            font: 14px monospace;
        }
        details[open] {
            color: #106955;
        }
        #error {
            color: #983722;
            padding: 0 20px;
        }
        button:disabled {
            opacity: 0.55;
        }
        @media (max-width: 750px) {
            article {
                grid-template-columns: 1fr;
            }
            header span {
                display: none;
            }
            main {
                margin: 24px auto;
            }
            section {
                height: 540px;
            }
            header label {
                font-size: 13px;
            }
        }
    </style>
    <header>
        <div class="mark">A</div>
        <strong>Agentkit</strong><span>/ &nbsp;Playground</span
        ><label
            >Speaker &nbsp;<select id="speaker">
                <option>Maya</option>
                <option>Lee</option>
            </select></label
        >
    </header>
    <main>
        <h1>Run an agent</h1>
        <p>
            Send a message, review the proposed action and expand a prompt or tool call in the
            trace.
        </p>
        <article>
            <section>
                <div class="row">
                    <strong id="agent">Conversation</strong><small>Local session</small>
                </div>
                <div id="chat"></div>
                <div id="waits"></div>
                <div id="error" role="alert"></div>
                <form>
                    <input
                        aria-label="Message"
                        value="Check order 42 and post an update"
                        required
                    /><button class="primary">Send</button>
                </form>
            </section>
            <section>
                <div class="row">
                    <strong>Run trace</strong
                    ><select aria-label="Run" id="runs"></select>
                </div>
                <div id="trace"></div>
            </section>
        </article>
    </main>
    <script>
        const el = (s) => document.querySelector(s),
            make = (tag, value, cls = "") => {
                const item = document.createElement(tag);
                item.textContent = value;
                item.className = cls;
                return item;
            };
        async function api(path, body) {
            const r = await fetch(path, {
                headers: { "x-speaker": el("#speaker").value, "content-type": "application/json" },
                ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
            });
            if (!r.ok) throw Error("Request failed. Check the current speaker and try again.");
            return path.startsWith("/events") ? r.text() : r.json();
        }
        async function trace() {
            const box = el("#trace"),
                id = el("#runs").value;
            box.replaceChildren();
            if (!id) {
                box.append(make("p", "Events will appear here when you send a message."));
                return;
            }
            const feed = await api("/events?run=" + encodeURIComponent(id));
            if (id !== el("#runs").value) return;
            // A model call that is retried voids the text and thinking since the last step.
            const events = [];
            let since = 0;
            for (const line of feed.split("\n").filter((line) => line.startsWith("data: "))) {
                const event = JSON.parse(line.slice(6));
                if (event.type === "error" && event.willRetry)
                    events.splice(
                        since,
                        Infinity,
                        ...events
                            .slice(since)
                            .filter((e) => e.type !== "text" && e.type !== "thinking"),
                    );
                events.push(event);
                if (event.type === "step") since = events.length;
            }
            for (const event of events) {
                const d = make("details", "");
                d.append(
                    make(
                        "summary",
                        String(event.seq).padStart(2, "0") +
                            "   " +
                            event.type +
                            "   " +
                            (event.name ||
                                event.wait?.status ||
                                event.result?.status ||
                                event.model ||
                                ""),
                    ),
                    make("pre", JSON.stringify(event, null, 2)),
                );
                box.append(d);
            }
        }
        let version = 0;
        async function refresh() {
            const current = ++version;
            const state = await api("/state"),
                chat = el("#chat"),
                waits = el("#waits");
            if (current !== version) return;
            el("#agent").textContent = state.agent;
            chat.replaceChildren();
            waits.replaceChildren();
            if (!state.messages.length)
                chat.append(
                    make("div", "Ready for a request from " + el("#speaker").value + ".", "bubble"),
                );
            for (const m of state.messages)
                chat.append(make("div", m.text, "bubble " + (m.role === "user" ? "mine" : "")));
            chat.scrollTop = chat.scrollHeight;
            for (const w of state.waits) {
                const card = make("div", "", "gate");
                card.append(
                    make("strong", w.kind === "approval" ? "Approve " + w.tool + "?" : w.tool),
                    make("pre", JSON.stringify(w.input, null, 2)),
                );
                const input = make("input", "");
                if (w.kind !== "approval") {
                    input.style.width = "100%";
                    input.placeholder = "Answer";
                    card.append(input);
                }
                for (const action of w.kind === "approval" ? ["Approve", "Decline"] : ["Answer"]) {
                    const b = make("button", action, action === "Decline" ? "" : "primary");
                    b.onclick = () =>
                        send("/waits/" + w.id, {
                            action: action.toLowerCase(),
                            value: input.value,
                        });
                    card.append(b);
                }
                waits.append(card);
            }
            el("#runs").replaceChildren(
                ...state.runs.map((r) => new Option(r.status + " · " + r.id.slice(0, 8), r.id)),
            );
            await trace();
        }
        async function send(path, body) {
            const controls = document.querySelectorAll("button,select");
            controls.forEach((b) => (b.disabled = true));
            el("#error").textContent = "";
            try {
                await api(path, body);
                await refresh();
            } catch (e) {
                el("#error").textContent = e.message;
            } finally {
                controls.forEach((b) => (b.disabled = false));
            }
        }
        el("form").onsubmit = (e) => {
            e.preventDefault();
            if (!el("form button").disabled)
                send("/messages", { text: el("form input").value, thread: "demo" });
        };
        el("#speaker").onchange = () => {
            el("form").reset();
            for (const id of ["#chat", "#waits", "#runs", "#trace", "#error"]) el(id).replaceChildren();
            refresh();
        };
        el("#runs").onchange = trace;
        refresh();
    </script>
</html>
`;
