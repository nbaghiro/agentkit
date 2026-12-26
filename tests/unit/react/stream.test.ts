import { describe, expect, it } from "vitest";
import type { ChatEvent } from "../../../sdk/src/channels/outbound.ts";
import {
    createSseParser,
    isChatEvent,
    parseChatEvent,
    readChatEvents,
    type ServerSentEvent,
} from "../../../sdk/src/react/stream.ts";

function body(chunks: string[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
            controller.close();
        },
    });
}

describe("createSseParser", () => {
    it("reads events split anywhere, with any line ending", () => {
        const seen: ServerSentEvent[] = [];
        const parser = createSseParser((event) => seen.push(event));
        parser.push(": comment\nid: 4\nevent: note\ndata: a");
        parser.push("\r");
        parser.push("\ndata: b\r\n\r\ndata\n\nid: bad\0\nretry: 10\nda");
        parser.push("ta:x\r\r\n");
        expect(seen).toEqual([
            { id: "4", event: "note", data: "a\nb" },
            { id: "4", event: "message", data: "" },
            { id: "4", event: "message", data: "x" },
        ]);
    });
});

describe("chat events", () => {
    const at = { run: "r", seq: 1 };
    it.each([
        { ...at, type: "start" },
        { ...at, type: "step" },
        { ...at, type: "text", delta: "x" },
        { ...at, type: "status", text: "Using x" },
        { ...at, type: "widget", name: "w", data: null, text: "" },
        { ...at, type: "error", code: "model_error", message: "m" },
        { ...at, type: "done", result: { status: "done" } },
    ])("accepts $type", (event) => {
        expect(isChatEvent(event)).toBe(true);
    });

    it.each([
        null,
        [],
        { type: "start" },
        { ...at, type: "text" },
        { ...at, type: "status" },
        { ...at, type: "widget", name: "w" },
        { ...at, type: "error", code: "x" },
        { ...at, type: "done", result: null },
        { ...at, type: "thinking", delta: "hm" },
    ])("rejects %j", (event) => {
        expect(isChatEvent(event)).toBe(false);
    });

    it("parses only JSON chat events", () => {
        expect(parseChatEvent("{nope")).toBeUndefined();
        expect(parseChatEvent("{\"type\":\"start\"}")).toBeUndefined();
        expect(parseChatEvent("{\"run\":\"r\",\"seq\":2,\"type\":\"start\"}")).toEqual({
            run: "r",
            seq: 2,
            type: "start",
        });
    });

    it("reads a body to its end, including an event with no blank line after it", async () => {
        const seen: ChatEvent[] = [];
        await readChatEvents(
            body([
                "id: 1\ndata: {\"run\":\"r\",\"seq\":1,\"type\":\"start\"}\n\n",
                "data: {\"run\":\"r\",\"seq\":2,\"type\":\"te",
                "xt\",\"delta\":\"Hi\"}\n\ndata: junk\n\n",
                "data: {\"run\":\"r\",\"seq\":3,\"type\":\"step\"}",
            ]),
            (event) => seen.push(event),
        );
        expect(seen.map((event) => event.type)).toEqual(["start", "text", "step"]);
    });
});
