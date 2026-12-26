import { describe, expect, it } from "vitest";
import type { ChatEvent } from "../../../sdk/src/channels/outbound.ts";
import {
    chatReducer,
    findWidget,
    initialChatState,
    type ChatAction,
    type ChatResult,
    type ChatState,
} from "../../../sdk/src/react/state.ts";

const RUN = "run_1";
let seq = 0;
type Body = ChatEvent extends infer E
    ? E extends ChatEvent
        ? Omit<E, "run" | "seq">
        : never
    : never;
const ev = (body: Body, run = RUN): ChatAction => ({
    type: "event",
    event: { run, seq: ++seq, ...body },
});
const fold = (actions: ChatAction[], from: ChatState = initialChatState()) =>
    actions.reduce(chatReducer, from);
const usage = { input: 0, output: 0 };
const result = (status: ChatResult["status"], extra: Partial<ChatResult> = {}) =>
    ({ status, text: "", usage, cost: 0, waits: [], ...extra }) as ChatResult;

describe("chatReducer", () => {
    it("starts with nothing", () => {
        expect(initialChatState("t1")).toMatchObject({ items: [], thread: "t1", status: "idle" });
    });

    it("adds the person's message and streams the reply's text", () => {
        const state = fold([
            { type: "send", id: "local:1", text: "Hi" },
            ev({ type: "start" }),
            ev({ type: "text", delta: "Hel" }),
            ev({ type: "text", delta: "lo" }),
        ]);
        expect(state.status).toBe("streaming");
        expect(state.run).toBe(RUN);
        expect(state.items).toEqual([
            { type: "message", id: "local:1", role: "user", text: "Hi" },
            expect.objectContaining({ role: "assistant", text: "Hello", live: true }),
        ]);
    });

    it("starts a new assistant message after a status line", () => {
        const state = fold([
            ev({ type: "text", delta: "Let me look." }),
            ev({ type: "status", text: "Using search", callId: "c1" }),
            ev({ type: "status", text: "Using search again", callId: "c1" }),
            ev({ type: "status", text: "Handed to billing" }),
            ev({ type: "text", delta: "Found it." }),
        ]);
        expect(state.items.map((item) => item.type)).toEqual([
            "message",
            "status",
            "status",
            "message",
        ]);
        expect(state.items[1]).toMatchObject({ text: "Using search again", callId: "c1" });
    });

    it("drops text after the last step when a model call is retried", () => {
        const state = fold([
            ev({ type: "start" }),
            ev({ type: "text", delta: "Kept. " }),
            ev({ type: "step" }),
            ev({ type: "text", delta: "Half a thou" }),
            ev({ type: "error", code: "model_error", message: "Overloaded", willRetry: true }),
        ]);
        expect(state.retrying).toBe(true);
        expect(state.items).toEqual([expect.objectContaining({ text: "Kept. " })]);
        const after = fold([ev({ type: "text", delta: "Again." })], state);
        expect(after.retrying).toBe(false);
        expect(after.items).toEqual([expect.objectContaining({ text: "Kept. Again." })]);
    });

    it("removes a message the retried call wrote in full", () => {
        const state = fold([
            ev({ type: "text", delta: "First" }),
            ev({ type: "step" }),
            ev({ type: "status", text: "Using search" }),
            ev({ type: "text", delta: "Gone" }),
            ev({ type: "error", code: "model_error", message: "x", willRetry: true }),
        ]);
        expect(
            state.items.map((item) => (item.type === "message" ? item.text : item.type)),
        ).toEqual(["First", "status"]);
    });

    it("replaces a widget with a later one of the same id, in place", () => {
        const state = fold([
            ev({
                type: "widget",
                name: "approval",
                id: "wait_1",
                data: { wait: "wait_1", title: "Approve?" },
                text: "Approve it?",
            }),
            ev({ type: "done", result: result("waiting") }),
            ev({ type: "text", delta: "Thanks" }, "run_2"),
        ]);
        expect(state.status).toBe("waiting");
        const settled = fold(
            [
                ev({
                    type: "widget",
                    name: "settled",
                    id: "wait_1",
                    data: { wait: "wait_1", outcome: "Approved by maya." },
                    text: "Approved by maya.",
                    card: { body: [{ type: "text", text: "send: Approved by maya." }] },
                }),
            ],
            state,
        );
        expect(settled.items).toHaveLength(2);
        expect(settled.items[0]).toMatchObject({ type: "widget", name: "settled", id: "wait_1" });
        expect(findWidget(settled, "wait_1")?.name).toBe("settled");
    });

    it("names widgets without an id by their run and position", () => {
        const state = fold([
            ev({ type: "widget", name: "order", data: { n: 1 }, text: "Order 1" }),
            ev({ type: "widget", name: "order", data: { n: 2 }, text: "Order 2" }),
        ]);
        expect(state.items).toHaveLength(2);
        expect(findWidget(state, "missing")).toBeUndefined();
    });

    it("marks a widget while its answer is sent, and keeps why it failed", () => {
        const start = fold([
            ev({ type: "widget", name: "question", id: "w1", data: { wait: "wait_9" }, text: "?" }),
        ]);
        const sending = chatReducer(start, { type: "answering", id: "wait_9" });
        expect(findWidget(sending, "w1")).toMatchObject({ pending: true });
        const failed = chatReducer(sending, { type: "answer-failed", id: "w1", message: "No" });
        expect(findWidget(failed, "w1")).toMatchObject({ pending: false, problem: "No" });
        const answered = chatReducer(failed, { type: "answered", id: "w1" });
        expect(findWidget(answered, "w1")).not.toHaveProperty("problem");
        expect(chatReducer(answered, { type: "answered", id: "nope" })).toBe(answered);
    });

    it("ends a run that finished", () => {
        const state = fold([
            ev({ type: "start" }),
            ev({ type: "text", delta: "Done." }),
            ev({ type: "done", result: result("done", { text: "Done." }) }),
        ]);
        expect(state.status).toBe("idle");
        expect(state.result?.status).toBe("done");
        expect(state.items).toEqual([expect.objectContaining({ text: "Done.", live: false })]);
    });

    it("shows the result's text when none streamed", () => {
        const state = fold([ev({ type: "done", result: result("done", { text: "Quiet reply" }) })]);
        expect(state.items).toEqual([expect.objectContaining({ text: "Quiet reply" })]);
        const stopped = fold([ev({ type: "done", result: result("stopped") })]);
        expect(stopped).toMatchObject({ status: "idle", items: [] });
    });

    it("shows a failed run's error once", () => {
        const failed = fold([
            ev({ type: "done", result: result("failed", { code: "model_error", error: "Broke" }) }),
        ]);
        expect(failed.status).toBe("failed");
        expect(failed.error).toEqual({ code: "model_error", message: "Broke" });
        expect(failed.items).toEqual([
            expect.objectContaining({ type: "error", message: "Broke" }),
        ]);

        const reported = fold([
            ev({ type: "error", code: "step_limit", message: "Too many steps" }),
            ev({ type: "done", result: result("limit", { code: "step_limit", error: "Limit" }) }),
        ]);
        expect(reported.items).toHaveLength(1);
        expect(reported.error).toEqual({ code: "step_limit", message: "Limit" });
    });

    it("records the thread, a failed request, a closed stream and a stop", () => {
        const sent = fold([
            { type: "thread", thread: "t9" },
            { type: "send", id: "l1", text: "Hi" },
            ev({ type: "text", delta: "Par" }),
        ]);
        expect(sent.thread).toBe("t9");
        const closed = chatReducer(sent, { type: "closed" });
        expect(closed.status).toBe("idle");
        expect(closed.items[1]).toMatchObject({ live: false });
        expect(chatReducer(closed, { type: "closed" })).toBe(closed);

        const failed = chatReducer(sent, { type: "failed", message: "Unreachable" });
        expect(failed).toMatchObject({ status: "failed", error: { message: "Unreachable" } });
        expect(failed.items.at(-1)).toMatchObject({ type: "error", message: "Unreachable" });

        const stopped = chatReducer(sent, { type: "stopped" });
        expect(stopped.status).toBe("idle");
        expect(chatReducer(failed, { type: "stopped" }).status).toBe("failed");

        const following = chatReducer(failed, { type: "following", run: "run_7" });
        expect(following).toMatchObject({ status: "streaming", run: "run_7", error: undefined });
    });
});
