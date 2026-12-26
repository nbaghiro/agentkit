import { useId, useMemo, useState, type ComponentType, type KeyboardEvent } from "react";
import type { Action, Json } from "../channels/channel.ts";
import type { FilledCard } from "../channels/widgets.ts";
import type { AnswerAction } from "./session.ts";
import type { ChatErrorLine, ChatItem, ChatMessage, ChatStatusLine, ChatWidget } from "./state.ts";
import { parseRichText, safeHref, type Inline } from "./text.ts";

export type CardButton = Extract<
    FilledCard["body"][number],
    { type: "buttons" }
>["buttons"][number];

/** What a widget component gets. `answer` and `press` are bound to this widget. */
export interface WidgetProps {
    widget: ChatWidget;
    name: string;
    data: Json;
    text: string;
    card: FilledCard | undefined;
    /** True while an answer to it is being sent. */
    pending: boolean;
    problem: string | undefined;
    answer: (action: AnswerAction, value?: string) => void;
    press: (action: string, value?: string, label?: string) => void;
}

export interface CardProps {
    card: FilledCard;
    disabled?: boolean | undefined;
    onButton: (button: CardButton & { act: Action }) => void;
}

export interface MessageProps {
    message: ChatMessage;
}

export interface StatusProps {
    line: ChatStatusLine;
}

export interface ErrorProps {
    line: ChatErrorLine;
}

export interface ComposerProps {
    onSend: (text: string) => void;
    /** Shown as a Stop button while a reply is arriving. */
    onStop?: (() => void) | undefined;
    busy?: boolean | undefined;
    disabled?: boolean | undefined;
    placeholder?: string | undefined;
}

/** Primitives `<Chat>` and `MessageList` draw with. Pass any of them to replace it. */
export interface ChatComponents {
    Message: ComponentType<MessageProps>;
    Status: ComponentType<StatusProps>;
    Error: ComponentType<ErrorProps>;
    /** The widget drawn when no component is named for its widget. */
    Widget: ComponentType<WidgetProps>;
    Card: ComponentType<CardProps>;
    Composer: ComponentType<ComposerProps>;
}

/** Components for widgets by name, such as `{ order: OrderCard }`. */
export type WidgetComponents = Record<string, ComponentType<WidgetProps>>;

/** A field of a widget's data as text, if it is a non-empty string. */
export function dataText(data: Json, key: string): string | undefined {
    if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
    const value = data[key];
    return typeof value === "string" && value !== "" ? value : undefined;
}

function Inlines({ inlines }: { inlines: Inline[] }) {
    return inlines.map((inline, index) => {
        switch (inline.type) {
            case "text":
                return inline.text;
            case "bold":
                return <strong key={index}>{inline.text}</strong>;
            case "code":
                return <code key={index}>{inline.text}</code>;
            case "link":
                return (
                    <a key={index} href={inline.href} target="_blank" rel="noreferrer noopener">
                        {inline.text}
                    </a>
                );
        }
    });
}

/** An assistant's text: paragraphs, lists, bold, code and links. Never HTML. */
export function RichText({ text }: { text: string }) {
    const blocks = useMemo(() => parseRichText(text), [text]);
    return (
        <div className="ak-chat-rich">
            {blocks.map((block, index) => {
                if (block.type === "paragraph") {
                    return (
                        <p key={index}>
                            <Inlines inlines={block.inlines} />
                        </p>
                    );
                }
                const items = block.items.map((item, i) => (
                    <li key={i}>
                        <Inlines inlines={item} />
                    </li>
                ));
                return block.ordered ? <ol key={index}>{items}</ol> : <ul key={index}>{items}</ul>;
            })}
        </div>
    );
}

export function Message({ message }: MessageProps) {
    const mine = message.role === "user";
    return (
        <div className="ak-chat-row" data-role={message.role}>
            <div className="ak-chat-bubble">
                <span className="ak-chat-sr">{mine ? "You: " : "Assistant: "}</span>
                {mine ? message.text : <RichText text={message.text} />}
                {message.live && <span className="ak-chat-caret" aria-hidden="true" />}
            </div>
        </div>
    );
}

export function Status({ line }: StatusProps) {
    return <p className="ak-chat-status">{line.text}</p>;
}

export function ErrorLine({ line }: ErrorProps) {
    return (
        <p className="ak-chat-error" role="alert">
            {line.message}
        </p>
    );
}

/** A filled layout card: title, then text, fields, list, image and buttons in order. */
export function CardView({ card, disabled, onButton }: CardProps) {
    return (
        <div className="ak-chat-card">
            {card.title !== undefined && card.title !== "" && <h3>{card.title}</h3>}
            {card.body.map((node, index) => {
                switch (node.type) {
                    case "text":
                        return (
                            <p key={index} className="ak-chat-text">
                                {node.text}
                            </p>
                        );
                    case "fields":
                        return (
                            <dl key={index} className="ak-chat-fields">
                                {node.fields.map((field, i) => (
                                    <div key={i} style={{ display: "contents" }}>
                                        <dt>{field.label}</dt>
                                        <dd>{field.value}</dd>
                                    </div>
                                ))}
                            </dl>
                        );
                    case "list":
                        return (
                            <ul key={index} className="ak-chat-list">
                                {node.items.map((item, i) => (
                                    <li key={i}>{item}</li>
                                ))}
                            </ul>
                        );
                    case "image": {
                        // Cards from older events may hold any URL; only http(s) is drawn.
                        const src = safeHref(node.url);
                        return src ? (
                            <img key={index} className="ak-chat-image" src={src} alt={node.alt} />
                        ) : null;
                    }
                    case "buttons":
                        return (
                            <div key={index} className="ak-chat-buttons">
                                {node.buttons.map((button, i) =>
                                    "url" in button ? (
                                        safeHref(button.url) === null ? null : (
                                            <a
                                                key={i}
                                                className="ak-chat-button"
                                                href={button.url}
                                                target="_blank"
                                                rel="noreferrer noopener"
                                            >
                                                {button.label}
                                            </a>
                                        )
                                    ) : (
                                        <button
                                            key={i}
                                            type="button"
                                            className="ak-chat-button"
                                            data-primary={
                                                "verb" in button.act &&
                                                button.act.verb === "approve"
                                                    ? ""
                                                    : undefined
                                            }
                                            disabled={disabled}
                                            onClick={() => onButton(button)}
                                        >
                                            {button.label}
                                        </button>
                                    ),
                                )}
                            </div>
                        );
                }
            })}
        </div>
    );
}

/** What a card button does: answers this widget's wait, or presses one of its actions. */
export function runButton(
    button: CardButton & { act: Action },
    props: Pick<WidgetProps, "answer" | "press">,
): void {
    const { act } = button;
    if ("wait" in act) {
        // "Ask for changes" declines; the page has no note to send with it.
        props.answer(act.verb === "changes" ? "decline" : act.verb, act.value);
    } else {
        props.press(act.action, act.value, button.label);
    }
}

/** A widget as its card when it has one, else as its text. */
export function DefaultWidget(
    props: WidgetProps & { Card?: ComponentType<CardProps> | undefined },
) {
    const Draw = props.Card ?? CardView;
    return (
        <div className="ak-chat-widget" data-widget={props.name}>
            {props.card ? (
                <Draw
                    card={props.card}
                    disabled={props.pending}
                    onButton={(button) => runButton(button, props)}
                />
            ) : (
                <p className="ak-chat-text">{props.text}</p>
            )}
            {props.problem !== undefined && (
                <p className="ak-chat-problem" role="alert">
                    {props.problem}
                </p>
            )}
        </div>
    );
}

export function Composer({ onSend, onStop, busy, disabled, placeholder }: ComposerProps) {
    const [draft, setDraft] = useState("");
    const id = useId();
    const submit = () => {
        const text = draft.trim();
        if (!text || disabled) return;
        setDraft("");
        onSend(text);
    };
    const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
        if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            submit();
        }
    };
    return (
        <form
            className="ak-chat-composer"
            onSubmit={(event) => {
                event.preventDefault();
                submit();
            }}
        >
            <label className="ak-chat-sr" htmlFor={id}>
                Message
            </label>
            <textarea
                id={id}
                rows={1}
                value={draft}
                placeholder={placeholder ?? "Write a message"}
                disabled={disabled}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={onKeyDown}
            />
            {busy && onStop ? (
                <button type="button" onClick={onStop}>
                    Stop
                </button>
            ) : (
                <button type="submit" disabled={disabled || draft.trim() === ""}>
                    Send
                </button>
            )}
        </form>
    );
}

export const defaultComponents: ChatComponents = {
    Message,
    Status,
    Error: ErrorLine,
    Widget: DefaultWidget,
    Card: CardView,
    Composer,
};

export interface WidgetViewProps {
    widget: ChatWidget;
    widgets?: WidgetComponents | undefined;
    components?: Partial<ChatComponents> | undefined;
    answer: (id: string, action: AnswerAction, value?: string) => void;
    press: (widget: string, action: string, value?: string, label?: string) => void;
}

/** Draws a widget with the component named for it, else the default. */
export function WidgetView({ widget, widgets, components, answer, press }: WidgetViewProps) {
    const props: WidgetProps = {
        widget,
        name: widget.name,
        data: widget.data,
        text: widget.text,
        card: widget.card,
        pending: widget.pending ?? false,
        problem: widget.problem,
        answer: (action, value) => answer(widget.id, action, value),
        press: (action, value, label) => press(widget.name, action, value, label),
    };
    const Named = widgets && Object.hasOwn(widgets, widget.name) ? widgets[widget.name] : undefined;
    if (Named) return <Named {...props} />;
    const Fallback = components?.Widget;
    if (Fallback) return <Fallback {...props} />;
    return <DefaultWidget {...props} Card={components?.Card} />;
}

export interface MessageListProps {
    items: readonly ChatItem[];
    widgets?: WidgetComponents | undefined;
    components?: Partial<ChatComponents> | undefined;
    answer: (id: string, action: AnswerAction, value?: string) => void;
    press: (widget: string, action: string, value?: string, label?: string) => void;
}

/** The conversation: messages, status lines, widgets and errors, in the order they came. */
export function MessageList({ items, widgets, components, answer, press }: MessageListProps) {
    const Draw = { ...defaultComponents, ...components };
    return (
        <ol className="ak-chat-items" aria-label="Messages">
            {items.map((item) => {
                switch (item.type) {
                    case "message":
                        return (
                            <li key={item.id}>
                                <Draw.Message message={item} />
                            </li>
                        );
                    case "status":
                        return (
                            <li key={item.id}>
                                <Draw.Status line={item} />
                            </li>
                        );
                    case "error":
                        return (
                            <li key={item.id}>
                                <Draw.Error line={item} />
                            </li>
                        );
                    case "widget":
                        return (
                            <li key={item.id}>
                                <WidgetView
                                    widget={item}
                                    widgets={widgets}
                                    components={components}
                                    answer={answer}
                                    press={press}
                                />
                            </li>
                        );
                }
            })}
        </ol>
    );
}
