import type { ChatEvent } from "../channels/outbound.ts";
import { readChatEvents } from "./stream.ts";
import {
    CHAT_UNREACHABLE,
    chatReducer,
    findWidget,
    initialChatState,
    type ChatAction,
    type ChatState,
} from "./state.ts";

export interface ChatOptions {
    /** Where the runtime's web handler is mounted, such as `/api/chat`. */
    url: string;
    /** The thread to carry on. Left out, the server starts one and the chat keeps it. */
    thread?: string;
    fetch?: typeof fetch;
    /** Headers for every request, such as a session token. A function is read on each request. */
    headers?: Record<string, string> | (() => Record<string, string>);
}

export type AnswerAction = "approve" | "decline" | "answer";

export interface ChatSession {
    getState: () => ChatState;
    subscribe: (listener: () => void) => () => void;
    /** Replaces the options used by later requests. A different `thread` starts the chat over. */
    configure(options: ChatOptions): void;
    /** Sends a message and reads its run as it streams. Never rejects. */
    send(text: string): Promise<void>;
    /** Answers a wait by its widget's id or the wait id, then follows the run on. Never rejects. */
    answer(id: string, action: AnswerAction, value?: string): Promise<void>;
    /** Presses a widget's button, which reaches the agent as the person's message. Never rejects. */
    press(widget: string, action: string, value?: string, label?: string): Promise<void>;
    /** Stops reading the stream. The run itself goes on on the server. */
    stop: () => void;
}

async function problemOf(response: Response): Promise<string> {
    const body: unknown = await response.json().catch(() => null);
    if (typeof body === "object" && body !== null && "error" in body) {
        const { error } = body;
        if (typeof error === "string" && error) return error;
    }
    return CHAT_UNREACHABLE;
}

const aborted = (error: unknown) => error instanceof Error && error.name === "AbortError";

// How often a reply whose stream drops is picked up again before the chat gives up.
const RECONNECTS = 3;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The chat's state and requests, without React. `useChat` wraps one of these. */
export function createChatSession(initial: ChatOptions): ChatSession {
    let options = initial;
    let state = initialChatState(initial.thread);
    let reading: AbortController | undefined;
    let made = 0;
    const listeners = new Set<() => void>();

    const dispatch = (action: ChatAction) => {
        const next = chatReducer(state, action);
        if (next === state) return;
        state = next;
        for (const listener of listeners) listener();
    };
    const base = () => options.url.replace(/\/$/, "");
    const headers = () =>
        typeof options.headers === "function" ? options.headers() : (options.headers ?? {});
    const fetcher: typeof fetch = (input, init) => (options.fetch ?? fetch)(input, init);

    // Reads a run's events. A stream that drops before the run is done is picked up again from
    // the last event seen.
    async function read(first: Response, signal: AbortSignal): Promise<void> {
        let response = first;
        let committed = state;
        for (let tries = 0; ; tries += 1) {
            if (!response.ok || !response.body) {
                dispatch({ type: "failed", message: await problemOf(response) });
                return;
            }
            const thread = response.headers.get("agentkit-thread");
            if (thread) dispatch({ type: "thread", thread });
            try {
                await readChatEvents(response.body, (event: ChatEvent) => {
                    if (signal.aborted) return;
                    dispatch({ type: "event", event });
                    // Live fragments share one sequence. Replay their whole stored event.
                    if (event.type !== "text") committed = state;
                });
            } catch (error) {
                if (signal.aborted || aborted(error) || tries >= RECONNECTS) throw error;
            }
            if (signal.aborted) return;
            const { run, status } = state;
            if (status !== "streaming" || !run || tries >= RECONNECTS) {
                dispatch({ type: "closed" });
                return;
            }
            await pause(500 * (tries + 1));
            if (signal.aborted) return;
            state = committed;
            const query = new URLSearchParams({ run, after: String(committed.seq) });
            response = await fetcher(`${base()}/events?${query.toString()}`, {
                headers: { ...headers(), accept: "text/event-stream" },
                signal,
            });
        }
    }

    function begin(): AbortController {
        if (reading) {
            reading.abort();
            dispatch({ type: "settle" });
        }
        const controller = new AbortController();
        reading = controller;
        return controller;
    }

    async function guarded(controller: AbortController, work: () => Promise<void>) {
        try {
            await work();
        } catch (error) {
            if (controller.signal.aborted || aborted(error)) return;
            dispatch({ type: "failed", message: CHAT_UNREACHABLE });
        } finally {
            if (reading === controller) reading = undefined;
        }
    }

    async function send(text: string): Promise<void> {
        const trimmed = text.trim();
        if (!trimmed) return;
        made += 1;
        dispatch({ type: "send", id: `local:${made}`, text: trimmed });
        const controller = begin();
        const { thread } = state;
        await guarded(controller, async () => {
            const response = await fetcher(`${base()}/messages`, {
                method: "POST",
                headers: {
                    ...headers(),
                    "content-type": "application/json",
                    accept: "text/event-stream",
                },
                body: JSON.stringify({ text: trimmed, ...(thread ? { thread } : {}) }),
                signal: controller.signal,
            });
            if (response.status === 202) {
                if (!controller.signal.aborted) dispatch({ type: "closed" });
                return;
            }
            await read(response, controller.signal);
        });
    }

    async function answer(id: string, action: AnswerAction, value?: string): Promise<void> {
        const widget = findWidget(state, id);
        const data = widget?.data;
        const named =
            typeof data === "object" && data !== null && !Array.isArray(data) ? data.wait : null;
        const wait = typeof named === "string" ? named : id;
        const run = widget?.run ?? state.run;
        dispatch({ type: "answering", id });
        // The answer returns once the run has gone on, so its events are followed meanwhile.
        const controller = run ? begin() : undefined;
        const following =
            controller && run
                ? guarded(controller, async () => {
                      dispatch({
                          type: "following",
                          run,
                          ...(widget?.waitSeq !== undefined ? { after: widget.waitSeq } : {}),
                      });
                      const query = new URLSearchParams({ run, after: String(state.seq) });
                      const response = await fetcher(`${base()}/events?${query.toString()}`, {
                          headers: { ...headers(), accept: "text/event-stream" },
                          signal: controller.signal,
                      });
                      await read(response, controller.signal);
                  })
                : Promise.resolve();
        const body =
            action === "decline"
                ? { verb: action, ...(value === undefined ? {} : { reason: value }) }
                : { verb: action, ...(value === undefined ? {} : { value }) };
        try {
            const response = await fetcher(`${base()}/waits/${encodeURIComponent(wait)}`, {
                method: "POST",
                headers: { ...headers(), "content-type": "application/json" },
                body: JSON.stringify(body),
            });
            if (!response.ok) {
                const message = await problemOf(response);
                controller?.abort();
                dispatch({ type: "answer-failed", id, message });
                return;
            }
            dispatch({ type: "answered", id });
        } catch {
            controller?.abort();
            dispatch({ type: "answer-failed", id, message: CHAT_UNREACHABLE });
            return;
        }
        await following;
    }

    async function press(widget: string, action: string, value?: string, label?: string) {
        const { thread } = state;
        if (!thread) return;
        made += 1;
        dispatch({ type: "send", id: `local:${made}`, text: label ?? value ?? action });
        const controller = begin();
        await guarded(controller, async () => {
            const pressed = await fetcher(`${base()}/actions`, {
                method: "POST",
                headers: { ...headers(), "content-type": "application/json" },
                body: JSON.stringify({ thread, widget, action, ...(value ? { value } : {}) }),
                signal: controller.signal,
            });
            if (pressed.status === 202) {
                if (!controller.signal.aborted) dispatch({ type: "closed" });
                return;
            }
            const body: unknown = pressed.ok ? await pressed.json() : null;
            const run =
                typeof body === "object" && body !== null && "run" in body ? body.run : undefined;
            if (typeof run !== "string") {
                dispatch({ type: "failed", message: await problemOf(pressed) });
                return;
            }
            const query = new URLSearchParams({ run, after: "0" });
            const response = await fetcher(`${base()}/events?${query.toString()}`, {
                headers: { ...headers(), accept: "text/event-stream" },
                signal: controller.signal,
            });
            await read(response, controller.signal);
        });
    }

    return {
        getState: () => state,
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        configure(next) {
            const moved = next.thread !== options.thread;
            options = next;
            if (!moved) return;
            // Another thread: stop reading this one and start from that thread's state.
            reading?.abort();
            reading = undefined;
            state = initialChatState(next.thread);
            for (const listener of listeners) listener();
        },
        send,
        answer,
        press,
        stop() {
            if (!reading) return;
            reading.abort();
            reading = undefined;
            dispatch({ type: "stopped" });
        },
    };
}
