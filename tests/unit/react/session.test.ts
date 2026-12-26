import { describe, expect, it } from "vitest";
import { createChatSession, type ChatOptions } from "../../../sdk/src/react/session.ts";
import { CHAT_UNREACHABLE, findWidget } from "../../../sdk/src/react/state.ts";

type Call = { url: string; init: RequestInit };
type Reply = Response | (() => Response | Promise<Response>) | Error;

const sse = (events: object[], headers: Record<string, string> = {}) =>
    new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream", ...headers },
    });
const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const urlOf = (input: string | URL | Request) =>
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
const bodyOf = (call: Call | undefined): unknown =>
    typeof call?.init.body === "string" ? JSON.parse(call.init.body) : undefined;

function fake(routes: Record<string, Reply[]>) {
    const calls: Call[] = [];
    const fetcher: typeof fetch = async (input, init = {}) => {
        const url = urlOf(input);
        calls.push({ url, init });
        const path = new URL(url, "http://x").pathname;
        const reply = routes[path]?.shift();
        if (!reply) throw new Error("No route for " + path);
        if (reply instanceof Error) throw reply;
        return typeof reply === "function" ? reply() : reply;
    };
    return { calls, fetcher };
}

const usage = { input: 0, output: 0 };
const run = "run_1";
const waiting = { status: "waiting", text: "", usage, cost: 0, waits: [] };
const finished = { status: "done", text: "Sent.", usage, cost: 0, waits: [] };
const approval = {
    run,
    seq: 3,
    type: "widget",
    waiting: true,
    name: "approval",
    id: "wait_1",
    data: { wait: "wait_1", title: "Approve?" },
    text: "Approve it?",
};

function session(routes: Record<string, Reply[]>, extra: Partial<ChatOptions> = {}) {
    const { calls, fetcher } = fake(routes);
    const chat = createChatSession({ url: "/api/chat/", fetch: fetcher, ...extra });
    return { chat, calls };
}

describe("createChatSession", () => {
    it("sends a message and folds the streamed run into state", async () => {
        const { chat, calls } = session(
            {
                "/api/chat/messages": [
                    sse(
                        [
                            { run, seq: 1, type: "start" },
                            { run, seq: 1, type: "text", delta: "Hi " },
                            { run, seq: 2, type: "text", delta: "there" },
                            { run, seq: 3, type: "done", result: finished },
                        ],
                        { "agentkit-thread": "abc" },
                    ),
                    sse([]),
                ],
            },
            { headers: () => ({ authorization: "Bearer t" }) },
        );
        let updates = 0;
        const off = chat.subscribe(() => (updates += 1));
        await chat.send("  Hello ");
        await chat.send("   ");
        off();

        const state = chat.getState();
        expect(updates).toBeGreaterThan(3);
        expect(state.thread).toBe("abc");
        expect(state.status).toBe("idle");
        expect(state.items.map((item) => (item.type === "message" ? item.text : ""))).toEqual([
            "Hello",
            "Hi there",
        ]);
        expect(calls[0]?.url).toBe("/api/chat/messages");
        expect(calls[0]?.init.method).toBe("POST");
        expect(calls[0]?.init.headers).toMatchObject({
            authorization: "Bearer t",
            accept: "text/event-stream",
        });
        expect(bodyOf(calls[0])).toEqual({ text: "Hello" });

        await chat.send("Again");
        expect(bodyOf(calls[1])).toEqual({ text: "Again", thread: "abc" });
        expect(chat.getState().status).toBe("idle");
    });

    it("carries the thread it was given and a fixed set of headers", async () => {
        const { chat, calls } = session(
            { "/api/chat/messages": [sse([])] },
            { thread: "t1", headers: { "x-a": "1" } },
        );
        await chat.send("Hi");
        expect(bodyOf(calls[0])).toEqual({ text: "Hi", thread: "t1" });
        expect(calls[0]?.init.headers).toMatchObject({ "x-a": "1" });
    });

    it("shows the server's error, or that the chat couldn't be reached", async () => {
        const { chat } = session({
            "/api/chat/messages": [
                json({ error: "Unauthorized" }, 401),
                json({}, 500),
                new Response("oops", { status: 502 }),
                new Error("offline"),
            ],
        });
        await chat.send("1");
        expect(chat.getState().error?.message).toBe("Unauthorized");
        await chat.send("2");
        expect(chat.getState().error?.message).toBe(CHAT_UNREACHABLE);
        await chat.send("3");
        expect(chat.getState().error?.message).toBe(CHAT_UNREACHABLE);
        await chat.send("4");
        expect(chat.getState()).toMatchObject({ status: "failed" });
    });

    it("stops reading when stopped, and uses options set later", async () => {
        let release: (() => void) | undefined;
        const { fetcher, calls } = fake({});
        const chat = createChatSession({ url: "/old", fetch: fetcher });
        const slow: typeof fetch = async (input, init) => {
            calls.push({ url: urlOf(input), init: init ?? {} });
            await new Promise<void>((resolve) => (release = resolve));
            init?.signal?.throwIfAborted();
            return sse([]);
        };
        chat.configure({ url: "/new", fetch: slow });
        const sending = chat.send("Hi");
        await Promise.resolve();
        expect(chat.getState().status).toBe("streaming");
        chat.stop();
        chat.stop();
        release?.();
        await sending;
        expect(calls[0]?.url).toBe("/new/messages");
        expect(chat.getState().status).toBe("idle");
        expect(chat.getState().error).toBeUndefined();
    });

    it("replays the whole text when a reply drops part way through one stored event", async () => {
        const { chat, calls } = session({
            "/api/chat/messages": [
                sse([{ run: "previous", seq: 10, type: "done", result: finished }]),
                sse([
                    { run, seq: 1, type: "start" },
                    { run, seq: 2, type: "text", delta: "Hi " },
                ]),
            ],
            "/api/chat/events": [
                sse([
                    { run, seq: 2, type: "text", delta: "Hi there" },
                    { run, seq: 4, type: "done", result: finished },
                ]),
            ],
        });
        await chat.send("First");
        await chat.send("Hello");
        expect(calls[2]?.url).toBe(`/api/chat/events?run=${run}&after=1`);
        expect(chat.getState().status).toBe("idle");
        expect(chat.getState().items.at(-1)).toMatchObject({ text: "Hi there", live: false });
    });

    it("settles the reply it stops reading when a new message is sent", async () => {
        let release: (() => void) | undefined;
        const { fetcher } = fake({});
        let sent = 0;
        const slow: typeof fetch = async (_input, init) => {
            sent += 1;
            if (sent === 2) return sse([]);
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(
                        new TextEncoder().encode(
                            `data: ${JSON.stringify({ run, seq: 1, type: "text", delta: "A" })}\n\n`,
                        ),
                    );
                    release = () => {
                        if (!init?.signal?.aborted) controller.close();
                    };
                    init?.signal?.addEventListener("abort", () => controller.error(new Error("x")));
                },
            });
            return new Response(body, { headers: { "content-type": "text/event-stream" } });
        };
        const chat = createChatSession({ url: "/c", fetch: fetcher });
        chat.configure({ url: "/c", fetch: slow });
        const first = chat.send("One");
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(chat.getState().items.at(-1)).toMatchObject({ text: "A", live: true });
        await chat.send("Two");
        release?.();
        await first;
        const replies = chat.getState().items.filter((i) => i.type === "message" && i.run);
        expect(replies.every((i) => i.type === "message" && !i.live)).toBe(true);
    });

    it("starts over when given another thread", async () => {
        const { chat, calls } = session({
            "/api/chat/messages": [sse([], { "agentkit-thread": "t1" }), sse([])],
        });
        await chat.send("Hi");
        // The same options again keep the thread the server named.
        chat.configure({ url: "/api/chat/" });
        expect(chat.getState().thread).toBe("t1");
        expect(chat.getState().items).toHaveLength(1);
        chat.configure({ url: "/api/chat/", thread: "t2" });
        expect(chat.getState()).toMatchObject({ thread: "t2", items: [] });
        expect(calls).toHaveLength(1);
    });

    it("answers a wait and follows its run on", async () => {
        const { chat, calls } = session({
            "/api/chat/messages": [sse([{ run, seq: 1, type: "start" }, approval])],
            "/api/chat/events": [
                sse([
                    {
                        ...approval,
                        seq: 5,
                        name: "settled",
                        waiting: false,
                        data: { wait: "wait_1", outcome: "Approved by maya." },
                        text: "Approved by maya.",
                    },
                    { run, seq: 6, type: "text", delta: "Sent." },
                    { run, seq: 7, type: "done", result: finished },
                ]),
            ],
            "/api/chat/waits/wait_1": [json({ status: "approved", run })],
        });
        await chat.send("Send it");
        expect(chat.getState().status).toBe("waiting");
        expect(calls).toHaveLength(1);

        await chat.answer("wait_1", "approve");
        const events = calls.find((call) => call.url.includes("/events"));
        expect(events?.url).toBe("/api/chat/events?run=run_1&after=3");
        const answer = calls.find((call) => call.url.includes("/waits/"));
        expect(answer?.init.method).toBe("POST");
        expect(bodyOf(answer)).toEqual({ verb: "approve" });

        const state = chat.getState();
        expect(state.status).toBe("idle");
        expect(findWidget(state, "wait_1")).toMatchObject({ name: "settled" });
        expect(findWidget(state, "wait_1")?.pending).toBeFalsy();
        expect(state.items.at(-1)).toMatchObject({ type: "message", text: "Sent." });
    });

    it("sends a decline's reason and an answer's value", async () => {
        const { chat, calls } = session({
            "/api/chat/waits/w1": [json({}), json({})],
        });
        await chat.answer("w1", "decline", "Not now");
        await chat.answer("w1", "answer", "Blue");
        expect(calls.map((call) => bodyOf(call))).toEqual([
            { verb: "decline", reason: "Not now" },
            { verb: "answer", value: "Blue" },
        ]);
        await chat.answer("w1", "decline");
        expect(chat.getState().items).toEqual([]);
    });

    it("keeps why an answer failed on its widget", async () => {
        const { chat } = session({
            "/api/chat/messages": [sse([approval, { run, seq: 4, type: "done", result: waiting }])],
            "/api/chat/events": [() => sse([]), () => sse([])],
            "/api/chat/waits/wait_1": [json({ error: "Invalid request" }, 400), new Error("down")],
        });
        await chat.send("Go");
        await chat.answer("wait_1", "approve");
        expect(chat.getState().status).toBe("waiting");
        expect(findWidget(chat.getState(), "wait_1")).toMatchObject({
            pending: false,
            problem: "Invalid request",
        });
        await chat.answer("wait_1", "decline");
        expect(findWidget(chat.getState(), "wait_1")?.problem).toBe(CHAT_UNREACHABLE);
    });

    it("presses a widget's button in the thread, then follows the run it starts", async () => {
        const done = { run: "run_2", seq: 1, type: "done", result: finished };
        const { chat, calls } = session(
            {
                "/api/chat/actions": [
                    json({ run: "run_2", thread: "t" }),
                    json({ error: "Nope" }, 400),
                ],
                "/api/chat/events": [sse([done])],
            },
            { thread: "t" },
        );
        await chat.press("order", "cancel", "7", "Cancel order");
        expect(bodyOf(calls[0])).toEqual({
            thread: "t",
            widget: "order",
            action: "cancel",
            value: "7",
        });
        expect(calls[1]?.url).toBe("/api/chat/events?run=run_2&after=0");
        expect(chat.getState().items[0]).toMatchObject({ role: "user", text: "Cancel order" });
        await chat.press("order", "cancel");
        expect(chat.getState().error).toMatchObject({ message: "Nope" });
        const none = session({});
        await none.chat.press("order", "cancel");
        expect(none.calls).toEqual([]);
    });
});
