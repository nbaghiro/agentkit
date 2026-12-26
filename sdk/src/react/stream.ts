import type { ChatEvent } from "../channels/outbound.ts";

export interface ServerSentEvent {
    id: string | null;
    event: string;
    data: string;
}

export interface SseParser {
    push(chunk: string): void;
}

/**
 * Reads server-sent events out of text as it arrives. Lines may end in `\n`, `\r\n` or `\r` and
 * may be split across chunks anywhere. Comments are dropped.
 */
export function createSseParser(onEvent: (event: ServerSentEvent) => void): SseParser {
    let buffered = "";
    let id: string | null = null;
    let event = "";
    let data: string[] = [];

    function line(text: string): void {
        if (text === "") {
            if (data.length > 0) {
                onEvent({ id, event: event || "message", data: data.join("\n") });
            }
            event = "";
            data = [];
            return;
        }
        if (text.startsWith(":")) return;
        const colon = text.indexOf(":");
        const field = colon < 0 ? text : text.slice(0, colon);
        const rest = colon < 0 ? "" : text.slice(colon + 1);
        const value = rest.startsWith(" ") ? rest.slice(1) : rest;
        if (field === "data") data.push(value);
        else if (field === "event") event = value;
        else if (field === "id" && !value.includes("\0")) id = value;
    }

    return {
        push(chunk) {
            buffered += chunk;
            for (;;) {
                const end = buffered.search(/\r\n|\n|\r/);
                // A lone \r at the very end may be the first half of \r\n.
                if (end < 0 || (buffered[end] === "\r" && end === buffered.length - 1)) return;
                const width = buffered.startsWith("\r\n", end) ? 2 : 1;
                line(buffered.slice(0, end));
                buffered = buffered.slice(end + width);
            }
        },
    };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a parsed `data:` line is a chat event this client knows how to read. */
export function isChatEvent(value: unknown): value is ChatEvent {
    if (!isObject(value) || typeof value.run !== "string" || typeof value.seq !== "number") {
        return false;
    }
    switch (value.type) {
        case "start":
        case "step":
            return true;
        case "text":
            return typeof value.delta === "string";
        case "status":
            return typeof value.text === "string";
        case "widget":
            return typeof value.name === "string" && typeof value.text === "string";
        case "error":
            return typeof value.code === "string" && typeof value.message === "string";
        case "done":
            return isObject(value.result) && typeof value.result.status === "string";
        default:
            return false;
    }
}

/** The chat event in one `data:` payload, or undefined for anything else. */
export function parseChatEvent(data: string): ChatEvent | undefined {
    let parsed: unknown;
    try {
        parsed = JSON.parse(data);
    } catch {
        return undefined;
    }
    return isChatEvent(parsed) ? parsed : undefined;
}

/** Reads a response body to its end, handing each chat event to `onEvent`. */
export async function readChatEvents(
    body: ReadableStream<Uint8Array>,
    onEvent: (event: ChatEvent) => void,
): Promise<void> {
    const parser = createSseParser(({ data }) => {
        const event = parseChatEvent(data);
        if (event) onEvent(event);
    });
    const reader = body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
        const { value, done } = await reader.read();
        if (done) {
            parser.push(decoder.decode() + "\n\n");
            return;
        }
        parser.push(decoder.decode(value, { stream: true }));
    }
}
