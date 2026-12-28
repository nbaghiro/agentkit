import type { Json } from "../channels/channel.ts";
import type { ChatEvent } from "../channels/outbound.ts";
import type { FilledCard } from "../channels/widgets.ts";

/** How a run ended, as the `done` event carries it. */
export type ChatResult = Extract<ChatEvent, { type: "done" }>["result"];

export interface ChatMessage {
    type: "message";
    id: string;
    role: "user" | "assistant";
    text: string;
    run?: string;
    /** True while an assistant message is still being written. */
    live?: boolean;
    /** How much of the text a finished model call has kept. A retry drops the rest. */
    kept?: number;
}

export interface ChatStatusLine {
    type: "status";
    id: string;
    run: string;
    text: string;
    callId?: string;
}

export interface ChatWidget {
    waitSeq?: number;
    type: "widget";
    /** The widget's own id, or one made from its run and position. */
    id: string;
    run: string;
    name: string;
    data: Json;
    text: string;
    card?: FilledCard;
    /** True while an answer to it is being sent. */
    pending?: boolean;
    /** Why the last answer to it didn't go through. */
    problem?: string;
}

export interface ChatErrorLine {
    type: "error";
    id: string;
    run?: string;
    code: string;
    message: string;
}

export type ChatItem = ChatMessage | ChatStatusLine | ChatWidget | ChatErrorLine;

export type ChatStatus = "idle" | "streaming" | "waiting" | "failed";

export interface ChatState {
    items: ChatItem[];
    /** The thread the server put the conversation in, from the `agentkit-thread` header. */
    thread: string | undefined;
    /** The latest run. */
    run: string | undefined;
    /** The highest event position seen, to follow a run on from. */
    seq: number;
    status: ChatStatus;
    /** A model call failed and is starting over. */
    retrying: boolean;
    error: { code: string; message: string } | undefined;
    result: ChatResult | undefined;
}

export type ChatAction =
    | { type: "send"; id: string; text: string }
    | { type: "thread"; thread: string }
    | { type: "event"; event: ChatEvent }
    | { type: "following"; run: string; after?: number }
    | { type: "answering"; id: string }
    | { type: "answered"; id: string }
    | { type: "answer-failed"; id: string; message: string }
    | { type: "failed"; message: string }
    | { type: "closed" }
    | { type: "stopped" }
    | { type: "settle" };

export const CHAT_UNREACHABLE =
    "The chat couldn't be reached. Check your connection and try again.";

export function initialChatState(thread?: string): ChatState {
    return {
        items: [],
        thread,
        run: undefined,
        seq: 0,
        status: "idle",
        retrying: false,
        error: undefined,
        result: undefined,
    };
}

/** The widget an id names: its own id, or the wait it asks about. */
export function findWidget(state: ChatState, id: string): ChatWidget | undefined {
    return state.items.find(
        (item): item is ChatWidget =>
            item.type === "widget" &&
            (item.id === id ||
                (typeof item.data === "object" &&
                    item.data !== null &&
                    !Array.isArray(item.data) &&
                    item.data.wait === id)),
    );
}

function upsert(items: ChatItem[], next: ChatItem): ChatItem[] {
    const at = items.findIndex((item) => item.type === next.type && item.id === next.id);
    if (at < 0) return [...items, next];
    return items.map((item, index) => (index === at ? next : item));
}

const mineIn =
    (run: string) =>
    (item: ChatItem): item is ChatMessage =>
        item.type === "message" && item.role === "assistant" && item.run === run;

function settle(items: ChatItem[], run: string | undefined): ChatItem[] {
    return items.map((item) =>
        item.type === "message" && item.live && (run === undefined || item.run === run)
            ? { ...item, live: false }
            : item,
    );
}

function patchWidget(state: ChatState, id: string, pending: boolean, problem?: string): ChatState {
    const found = findWidget(state, id);
    if (!found) return state;
    const { problem: _old, ...rest } = found;
    const next: ChatWidget = { ...rest, pending, ...(problem === undefined ? {} : { problem }) };
    return { ...state, items: state.items.map((item) => (item === found ? next : item)) };
}

function onEvent(state: ChatState, event: ChatEvent): ChatState {
    const { run } = event;
    const at = { ...state, seq: state.run === run ? Math.max(state.seq, event.seq) : event.seq };
    switch (event.type) {
        case "start":
            return { ...at, run, status: "streaming", retrying: false, error: undefined };
        case "text": {
            const last = at.items.at(-1);
            if (last?.type === "message" && last.role === "assistant" && last.run === run) {
                const grown: ChatMessage = { ...last, text: last.text + event.delta, live: true };
                return { ...at, retrying: false, items: [...at.items.slice(0, -1), grown] };
            }
            const message: ChatMessage = {
                type: "message",
                id: `${run}:text:${at.items.length}`,
                role: "assistant",
                text: event.delta,
                run,
                live: true,
                kept: 0,
            };
            return { ...at, retrying: false, items: [...at.items, message] };
        }
        case "status": {
            const line: ChatStatusLine = {
                type: "status",
                id: event.callId ? `${run}:call:${event.callId}` : `${run}:status:${event.seq}`,
                run,
                text: event.text,
                ...(event.callId ? { callId: event.callId } : {}),
            };
            return { ...at, items: upsert(at.items, line) };
        }
        case "widget": {
            const widget: ChatWidget = {
                type: "widget",
                id: event.id ?? `${run}:widget:${event.seq}`,
                run,
                name: event.name,
                ...(event.waiting ? { waitSeq: event.seq } : {}),
                data: event.data,
                text: event.text,
                ...(event.card ? { card: event.card } : {}),
            };
            const items = upsert(at.items, widget);
            if (event.waiting)
                return {
                    ...at,
                    items: settle(items, run),
                    run,
                    status: "waiting",
                    retrying: false,
                };
            return { ...at, items, ...(event.waiting === false ? { status: "streaming" } : {}) };
        }
        case "step":
            return {
                ...at,
                items: at.items.map((item) =>
                    mineIn(run)(item) ? { ...item, kept: item.text.length } : item,
                ),
            };
        case "error": {
            if (event.willRetry) {
                // The model call starts over, so what it wrote since the last step goes.
                const items = at.items
                    .map((item) =>
                        mineIn(run)(item)
                            ? { ...item, text: item.text.slice(0, item.kept ?? 0) }
                            : item,
                    )
                    .filter((item) => !(mineIn(run)(item) && !item.text));
                return { ...at, items, retrying: true };
            }
            const error = { code: event.code, message: event.message };
            const line: ChatErrorLine = {
                type: "error",
                id: `${run}:error:${event.seq}`,
                run,
                ...error,
            };
            return { ...at, items: [...at.items, line], error, retrying: false };
        }
        case "done":
            return finish(at, run, event.result);
    }
}

function finish(state: ChatState, run: string, result: ChatResult): ChatState {
    let items = settle(state.items, run);
    const ended = { ...state, result, retrying: false };
    switch (result.status) {
        case "done":
        case "stopped": {
            if (result.status === "done" && result.text && !items.some(mineIn(run))) {
                const reply: ChatMessage = {
                    type: "message",
                    id: `${run}:text:${items.length}`,
                    role: "assistant",
                    text: result.text,
                    run,
                };
                items = [...items, reply];
            }
            return { ...ended, items, status: "idle" };
        }
        case "waiting":
            return { ...ended, items, status: "waiting" };
        case "limit":
        case "failed": {
            const error = { code: result.code, message: result.error };
            if (!items.some((item) => item.type === "error" && item.run === run)) {
                items = [...items, { type: "error", id: `${run}:error:end`, run, ...error }];
            }
            return { ...ended, items, status: "failed", error };
        }
    }
}

/** Folds an action into the chat. Pure, so it runs the same in tests and in `useChat`. */
export function chatReducer(state: ChatState, action: ChatAction): ChatState {
    switch (action.type) {
        case "send": {
            const message: ChatMessage = {
                type: "message",
                id: action.id,
                role: "user",
                text: action.text,
            };
            return {
                ...state,
                items: [...state.items, message],
                run: undefined,
                seq: 0,
                result: undefined,
                status: "streaming",
                retrying: false,
                error: undefined,
            };
        }
        case "thread":
            return { ...state, thread: action.thread };
        case "event":
            return onEvent(state, action.event);
        case "following":
            return {
                ...state,
                run: action.run,
                seq: state.run === action.run ? state.seq : (action.after ?? 0),
                status: "streaming",
                error: undefined,
            };
        case "answering":
            return patchWidget(state, action.id, true);
        case "answered":
            return patchWidget(state, action.id, false);
        case "answer-failed": {
            const widget = findWidget(state, action.id);
            const waiting =
                widget?.pending && widget.run === state.run && widget.name !== "settled";
            return patchWidget(
                waiting ? { ...state, status: "waiting" } : state,
                action.id,
                false,
                action.message,
            );
        }
        case "failed": {
            const error = { code: "unavailable", message: action.message };
            const line: ChatErrorLine = {
                type: "error",
                id: `request:error:${state.items.length}`,
                ...error,
            };
            return {
                ...state,
                items: [...settle(state.items, undefined), line],
                status: "failed",
                retrying: false,
                error,
            };
        }
        case "closed":
            // A stream that ends without `done` leaves nothing running on this page.
            return state.status === "streaming"
                ? { ...state, items: settle(state.items, undefined), status: "idle" }
                : state;
        case "settle":
            // The page stopped reading a reply to start another; what it showed is final here.
            return { ...state, items: settle(state.items, undefined) };
        case "stopped":
            return {
                ...state,
                items: settle(state.items, undefined),
                status: state.status === "streaming" ? "idle" : state.status,
                retrying: false,
            };
    }
}
