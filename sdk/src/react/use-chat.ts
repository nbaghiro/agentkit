import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { createChatSession, type AnswerAction, type ChatOptions } from "./session.ts";
import type { ChatState } from "./state.ts";

export interface ChatController {
    state: ChatState;
    /** The thread the conversation is in, once the server has named it. */
    thread: string | undefined;
    send: (text: string) => void;
    /** Answers a wait, by its widget's id or the wait id. */
    answer: (id: string, action: AnswerAction, value?: string) => void;
    /** Presses a widget's button with its action and value. */
    press: (widget: string, action: string, value?: string, label?: string) => void;
    /** Stops reading the reply. The run goes on on the server. */
    stop: () => void;
}

/**
 * A chat with an agent behind the runtime's web handler: sends messages, reads each run as it
 * streams, and answers waits. Headless, so any markup can draw `state.items`.
 */
export function useChat(options: ChatOptions): ChatController {
    const [session] = useState(() => createChatSession(options));
    const state = useSyncExternalStore(session.subscribe, session.getState, session.getState);

    useEffect(() => {
        session.configure(options);
    });
    useEffect(() => () => session.stop(), [session]);

    const send = useCallback(
        (text: string) => {
            session.send(text).catch(() => undefined);
        },
        [session],
    );
    const answer = useCallback(
        (id: string, action: AnswerAction, value?: string) => {
            session.answer(id, action, value).catch(() => undefined);
        },
        [session],
    );
    const press = useCallback(
        (widget: string, action: string, value?: string, label?: string) => {
            session.press(widget, action, value, label).catch(() => undefined);
        },
        [session],
    );

    return { state, thread: state.thread, send, answer, press, stop: session.stop };
}
