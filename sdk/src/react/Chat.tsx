import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { ChatOptions } from "./session.ts";
import { CHAT_CSS } from "./styles.ts";
import { themeVariables, type ChatThemeInput } from "./theme.ts";
import { useChat, type ChatController } from "./use-chat.ts";
import {
    CardView,
    DefaultWidget,
    MessageList,
    dataText,
    defaultComponents,
    type ChatComponents,
    type WidgetComponents,
    type WidgetProps,
} from "./primitives.tsx";

function Problem({ problem }: { problem: string | undefined }) {
    return problem === undefined ? null : (
        <p className="ak-chat-problem" role="alert">
            {problem}
        </p>
    );
}

/** A wait for approval: what is asked, the input under review, and Approve and Decline. */
export function ApprovalWidget(props: WidgetProps) {
    const { data, pending, answer } = props;
    const title = dataText(data, "title") ?? props.card?.title;
    const summary = dataText(data, "summary") ?? props.text;
    const input = dataText(data, "input");
    return (
        <div className="ak-chat-widget" data-widget="approval">
            <div className="ak-chat-card">
                {title !== undefined && <h3>{title}</h3>}
                <p className="ak-chat-text">{summary}</p>
                {input !== undefined && <pre className="ak-chat-input-preview">{input}</pre>}
                <div className="ak-chat-buttons">
                    <button
                        type="button"
                        className="ak-chat-button"
                        data-primary=""
                        disabled={pending}
                        onClick={() => answer("approve")}
                    >
                        Approve
                    </button>
                    <button
                        type="button"
                        className="ak-chat-button"
                        disabled={pending}
                        onClick={() => answer("decline")}
                    >
                        Decline
                    </button>
                </div>
            </div>
            <Problem problem={props.problem} />
        </div>
    );
}

/** A question from the agent, with a box to answer it in. */
export function QuestionWidget(props: WidgetProps) {
    const { data, pending, answer } = props;
    const [value, setValue] = useState("");
    const id = useId();
    const title = dataText(data, "title") ?? props.card?.title;
    const question = dataText(data, "question") ?? props.text;
    return (
        <div className="ak-chat-widget" data-widget="question">
            <form
                className="ak-chat-card"
                onSubmit={(event) => {
                    event.preventDefault();
                    const text = value.trim();
                    if (text) answer("answer", text);
                }}
            >
                {title !== undefined && <h3>{title}</h3>}
                <label className="ak-chat-text" htmlFor={id}>
                    {question}
                </label>
                <div className="ak-chat-answer">
                    <input
                        id={id}
                        value={value}
                        disabled={pending}
                        onChange={(event) => setValue(event.target.value)}
                    />
                    <button
                        type="submit"
                        className="ak-chat-button"
                        data-primary=""
                        disabled={pending || value.trim() === ""}
                    >
                        Answer
                    </button>
                </div>
            </form>
            <Problem problem={props.problem} />
        </div>
    );
}

/** The widgets the runtime makes itself. `widgets` on `<Chat>` can replace any of them. */
export const builtInWidgets: WidgetComponents = {
    approval: ApprovalWidget,
    question: QuestionWidget,
    connection: DefaultWidget,
    choices: DefaultWidget,
    settled: DefaultWidget,
};

export interface ChatViewProps {
    chat: ChatController;
    /** Brand tokens, set as --ak-* custom properties on the chat. */
    theme?: ChatThemeInput | undefined;
    components?: Partial<ChatComponents> | undefined;
    /** Components for widgets by name. They replace the built-in ones of the same name. */
    widgets?: WidgetComponents | undefined;
    /** Shown in the thread before the first message. */
    empty?: ReactNode;
    placeholder?: string | undefined;
    className?: string | undefined;
}

/** The styled chat, drawn from a controller such as `useChat` returns. */
export function ChatView({
    chat,
    theme,
    components,
    widgets,
    empty,
    placeholder,
    className,
}: ChatViewProps) {
    const { state } = chat;
    const thread = useRef<HTMLDivElement>(null);
    const Draw = { ...defaultComponents, ...components };
    const last = state.items.at(-1);
    const tail = last?.type === "message" ? last.text.length : (last?.id ?? "");

    useEffect(() => {
        const node = thread.current;
        if (node) node.scrollTop = node.scrollHeight;
    }, [state.items.length, tail]);

    const style: CSSProperties = themeVariables(theme);
    const busy = state.status === "streaming";
    return (
        <section
            className={className ? `ak-chat ${className}` : "ak-chat"}
            style={style}
            data-status={state.status}
            aria-label="Chat"
        >
            <style>{CHAT_CSS}</style>
            <div className="ak-chat-thread" ref={thread}>
                {state.items.length === 0 && empty !== undefined && (
                    <div className="ak-chat-note">{empty}</div>
                )}
                <MessageList
                    items={state.items}
                    widgets={{ ...builtInWidgets, ...widgets }}
                    components={{ Card: CardView, ...components }}
                    answer={chat.answer}
                    press={chat.press}
                />
                {state.retrying && (
                    <p className="ak-chat-note" role="status">
                        Trying again
                    </p>
                )}
            </div>
            <Draw.Composer
                onSend={chat.send}
                onStop={chat.stop}
                busy={busy}
                placeholder={placeholder}
            />
        </section>
    );
}

export type ChatProps = ChatOptions & Omit<ChatViewProps, "chat">;

/**
 * A ready chat with an agent behind the runtime's web handler. Styles come with it, set from
 * `theme`; `components` and `widgets` replace any part of how it draws.
 */
export function Chat({ url, thread, fetch, headers, ...view }: ChatProps) {
    const chat = useChat({
        url,
        ...(thread === undefined ? {} : { thread }),
        ...(fetch === undefined ? {} : { fetch }),
        ...(headers === undefined ? {} : { headers }),
    });
    return <ChatView chat={chat} {...view} />;
}
