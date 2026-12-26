import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { FilledCard } from "../../../sdk/src/channels/widgets.ts";
import { Chat, ChatView, builtInWidgets } from "../../../sdk/src/react/Chat.tsx";
import {
    CardView,
    Composer,
    MessageList,
    RichText,
    WidgetView,
    runButton,
    type MessageProps,
    type WidgetProps,
} from "../../../sdk/src/react/primitives.tsx";
import {
    initialChatState,
    type ChatItem,
    type ChatState,
    type ChatWidget,
} from "../../../sdk/src/react/state.ts";
import { defaultTheme, themeVariables } from "../../../sdk/src/react/theme.ts";
import { useChat, type ChatController } from "../../../sdk/src/react/use-chat.ts";

const card: FilledCard = {
    title: "Order 42",
    body: [
        { type: "text", text: "Ready to ship." },
        { type: "image", url: "https://example.com/box.png", alt: "The box" },
        { type: "fields", fields: [{ label: "Total", value: "$12" }] },
        { type: "list", items: ["Mug", "Tea"] },
        {
            type: "buttons",
            buttons: [
                { label: "Track", url: "https://example.com/track" },
                { label: "Cancel", act: { widget: "order", action: "cancel", value: "42" } },
                { label: "Approve", act: { wait: "wait_1", verb: "approve" } },
            ],
        },
    ],
};

const widget = (extra: Partial<ChatWidget> = {}): ChatWidget => ({
    type: "widget",
    id: "w1",
    run: "run_1",
    name: "order",
    data: { id: 42 },
    text: "Order 42 is ready.",
    ...extra,
});

function controller(items: ChatItem[], extra: Partial<ChatState> = {}): ChatController {
    return {
        state: { ...initialChatState(), items, ...extra },
        thread: undefined,
        send: noop,
        answer: noop,
        press: noop,
        stop: noop,
    };
}

const noop = () => undefined;

describe("CardView", () => {
    it("draws every kind of node", () => {
        const html = renderToString(<CardView card={card} onButton={noop} />);
        expect(html).toContain("<h3>Order 42</h3>");
        expect(html).toContain("Ready to ship.");
        expect(html).toContain("src=\"https://example.com/box.png\"");
        expect(html).toContain("alt=\"The box\"");
        expect(html).toContain("<dt>Total</dt><dd>$12</dd>");
        expect(html).toContain("<li>Mug</li><li>Tea</li>");
        expect(html).toContain("href=\"https://example.com/track\"");
        expect(html).toMatch(/<button[^>]*data-primary=""[^>]*>Approve<\/button>/);
        expect(html).toMatch(/<button(?![^>]*data-primary)[^>]*>Cancel<\/button>/);
    });

    it("draws no image or link whose URL isn't http or https", () => {
        const unsafe: FilledCard = {
            body: [
                { type: "image", url: "javascript:alert(1)", alt: "x" },
                {
                    type: "buttons",
                    buttons: [
                        { label: "Bad", url: "javascript:alert(1)" },
                        { label: "Good", url: "https://example.com/ok" },
                    ],
                },
            ],
        };
        const html = renderToString(<CardView card={unsafe} onButton={noop} />);
        expect(html).not.toContain("javascript");
        expect(html).not.toContain("<img");
        expect(html).toContain("href=\"https://example.com/ok\"");
    });

    it("runs a button as an answer to its wait or a press of its action", () => {
        const props = { answer: vi.fn(), press: vi.fn() };
        runButton({ label: "Approve", act: { wait: "wait_1", verb: "approve" } }, props);
        runButton({ label: "Fix", act: { wait: "wait_1", verb: "changes", value: "x" } }, props);
        runButton({ label: "Cancel", act: { widget: "order", action: "cancel" } }, props);
        expect(props.answer).toHaveBeenNthCalledWith(1, "approve", undefined);
        expect(props.answer).toHaveBeenNthCalledWith(2, "decline", "x");
        expect(props.press).toHaveBeenCalledWith("cancel", undefined, "Cancel");
    });
});

describe("WidgetView", () => {
    const answer = vi.fn();
    const press = vi.fn();

    it("draws a card when there is one, else the text", () => {
        expect(
            renderToString(<WidgetView widget={widget({ card })} answer={answer} press={press} />),
        ).toContain("Order 42");
        const plain = renderToString(
            <WidgetView widget={widget({ problem: "It failed" })} answer={answer} press={press} />,
        );
        expect(plain).toContain("Order 42 is ready.");
        expect(plain).toContain("It failed");
    });

    it("uses the component named for the widget, bound to it", () => {
        let seen: WidgetProps | undefined;
        const Order = (props: WidgetProps) => {
            seen = props;
            return <b>Custom {props.text}</b>;
        };
        const html = renderToString(
            <WidgetView
                widget={widget()}
                widgets={{ order: Order }}
                answer={answer}
                press={press}
            />,
        );
        expect(html).toContain("Custom");
        seen?.answer("approve", "v");
        seen?.press("cancel", "42", "Cancel");
        expect(answer).toHaveBeenCalledWith("w1", "approve", "v");
        expect(press).toHaveBeenCalledWith("order", "cancel", "42", "Cancel");
        expect(seen).toMatchObject({ name: "order", data: { id: 42 }, pending: false });
    });

    it("falls back to the components' Widget and Card", () => {
        const Fallback = () => <i>fallback</i>;
        expect(
            renderToString(
                <WidgetView
                    widget={widget()}
                    widgets={{}}
                    components={{ Widget: Fallback }}
                    answer={answer}
                    press={press}
                />,
            ),
        ).toContain("fallback");
        const MyCard = () => <i>my card</i>;
        expect(
            renderToString(
                <WidgetView
                    widget={widget({ card })}
                    components={{ Card: MyCard }}
                    answer={answer}
                    press={press}
                />,
            ),
        ).toContain("my card");
    });
});

describe("MessageList", () => {
    const items: ChatItem[] = [
        { type: "message", id: "u1", role: "user", text: "**not bold**" },
        {
            type: "message",
            id: "a1",
            role: "assistant",
            text: "Hi **there**\n\n- one\n- two\n\n1. first\n\nSee `code` at https://example.com.",
            run: "run_1",
            live: true,
        },
        { type: "status", id: "s1", run: "run_1", text: "Using search" },
        widget(),
        { type: "error", id: "e1", code: "model_error", message: "Model failed" },
    ];

    it("draws messages, status lines, widgets and errors in order", () => {
        const html = renderToString(<MessageList items={items} answer={noop} press={noop} />);
        expect(html).toContain("**not bold**");
        expect(html).toContain("<strong>there</strong>");
        expect(html).toContain("<ul><li>one</li><li>two</li></ul>");
        expect(html).toContain("<ol><li>first</li></ol>");
        expect(html).toContain("<code>code</code>");
        expect(html).toContain("href=\"https://example.com/\"");
        expect(html).toContain("ak-chat-caret");
        expect(html).toContain("Using search");
        expect(html).toContain("Order 42 is ready.");
        expect(html).toContain("Model failed");
        expect(html.indexOf("Using search")).toBeLessThan(html.indexOf("Model failed"));
    });

    it("takes components in place of the primitives", () => {
        const Message = ({ message }: MessageProps) => <p>{`says ${message.text}`}</p>;
        const html = renderToString(
            <MessageList items={[items[0]!]} components={{ Message }} answer={noop} press={noop} />,
        );
        expect(html).toContain("says **not bold**");
    });

    it("draws rich text without HTML", () => {
        expect(renderToString(<RichText text="<b>x</b>" />)).toContain("&lt;b&gt;x&lt;/b&gt;");
    });
});

describe("built-in widgets", () => {
    it("draws an approval with Approve and Decline", () => {
        const html = renderToString(
            <ChatView
                chat={controller([
                    widget({
                        id: "wait_1",
                        name: "approval",
                        data: {
                            wait: "wait_1",
                            title: "Support needs approval",
                            summary: "Support wants to use send_email.",
                            input: "{ \"to\": \"maya\" }",
                        },
                        text: "Support wants to use send_email.",
                        pending: true,
                    }),
                ])}
            />,
        );
        expect(html).toContain("Support needs approval");
        expect(html).toContain("Support wants to use send_email.");
        expect(html).toContain("&quot;to&quot;");
        expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Approve<\/button>/);
        expect(html).toContain(">Decline</button>");
    });

    it("shows why an approval's answer failed", () => {
        const Approval = builtInWidgets.approval!;
        const html = renderToString(
            <Approval
                widget={widget()}
                name="approval"
                data={{}}
                text="Approve?"
                card={undefined}
                pending={false}
                problem="Try again"
                answer={noop}
                press={noop}
            />,
        );
        expect(html).toContain("Approve?");
        expect(html).toContain("Try again");
    });

    it("draws a question with a box to answer in", () => {
        const html = renderToString(
            <ChatView
                chat={controller([
                    widget({
                        id: "wait_2",
                        name: "question",
                        data: { wait: "wait_2", question: "Which colour?" },
                        text: "Which colour?",
                        card: { title: "Support has a question", body: [] },
                    }),
                ])}
            />,
        );
        expect(html).toContain("Support has a question");
        expect(html).toContain("Which colour?");
        expect(html).toContain("<input");
        expect(html).toContain(">Answer</button>");
    });

    it("draws settled, choices and connection widgets as their cards", () => {
        const html = renderToString(
            <ChatView
                chat={controller([
                    widget({
                        id: "wait_1",
                        name: "settled",
                        card: { body: [{ type: "text", text: "send_email: Approved by maya." }] },
                    }),
                    widget({
                        id: "c1",
                        name: "choices",
                        card: {
                            body: [
                                {
                                    type: "buttons",
                                    buttons: [
                                        {
                                            label: "Red",
                                            act: {
                                                widget: "choices",
                                                action: "choose",
                                                value: "r",
                                            },
                                        },
                                    ],
                                },
                            ],
                        },
                    }),
                ])}
            />,
        );
        expect(html).toContain("Approved by maya.");
        expect(html).toContain(">Red</button>");
    });
});

describe("ChatView and Chat", () => {
    it("sets the theme as custom properties and injects its styles", () => {
        const html = renderToString(
            <ChatView
                chat={controller([])}
                theme={{ color: { accent: "#123456" }, radius: { bubble: "4px" } }}
                empty="Ask anything"
                className="mine"
            />,
        );
        expect(html).toContain("--ak-color-accent:#123456");
        expect(html).toContain("--ak-radius-bubble:4px");
        expect(html).toContain(`--ak-color-ink:${defaultTheme.color.ink}`);
        expect(html).toContain("<style>");
        expect(html).toContain("class=\"ak-chat mine\"");
        expect(html).toContain("Ask anything");
    });

    it("shows a retry, and a Stop button while a reply streams", () => {
        const html = renderToString(
            <ChatView chat={controller([], { status: "streaming", retrying: true })} />,
        );
        expect(html).toContain("Trying again");
        expect(html).toContain(">Stop</button>");
    });

    it("takes a custom composer and widgets", () => {
        const Mine = () => <div>my composer</div>;
        const Approval = () => <div>my approval</div>;
        const html = renderToString(
            <ChatView
                chat={controller([widget({ name: "approval" })])}
                components={{ Composer: Mine }}
                widgets={{ approval: Approval }}
            />,
        );
        expect(html).toContain("my composer");
        expect(html).toContain("my approval");
    });

    it("renders with its own chat before anything is sent", () => {
        const html = renderToString(
            <Chat url="/api/chat" thread="t1" headers={{ a: "b" }} placeholder="Ask Support" />,
        );
        expect(html).toContain("placeholder=\"Ask Support\"");
        expect(html).toContain("data-status=\"idle\"");
        expect(renderToString(<Chat url="/api/chat" />)).toContain("Write a message");
    });

    it("sends, answers and presses through the chat it made", async () => {
        let chat: ChatController | undefined;
        const Probe = () => {
            chat = useChat({ url: "/api/chat", thread: "t", fetch: fetcher });
            return null;
        };
        const calls: string[] = [];
        const fetcher: typeof fetch = async (input) => {
            calls.push(typeof input === "string" ? input : "other");
            return new Response("", { headers: { "content-type": "text/event-stream" } });
        };
        renderToString(<Probe />);
        chat?.send("Hi");
        chat?.answer("w1", "approve");
        chat?.press("choices", "choose", "r", "Red");
        chat?.stop();
        await vi.waitFor(() => expect(calls).toHaveLength(3));
        expect(calls).toEqual(["/api/chat/messages", "/api/chat/waits/w1", "/api/chat/actions"]);
    });

    it("draws a composer that sends", () => {
        expect(renderToString(<Composer onSend={noop} disabled />)).toContain("disabled");
    });
});

describe("themeVariables", () => {
    it("fills what a theme leaves out and skips unsafe values", () => {
        const vars = themeVariables({ color: { ink: "red;}" }, font: { size: "16px" } });
        expect(vars["--ak-color-ink"]).toBeUndefined();
        expect(vars["--ak-font-size"]).toBe("16px");
        expect(vars["--ak-shadow-card"]).toBe(defaultTheme.shadow.card);
        expect(Object.keys(themeVariables())).toHaveLength(28);
    });
});
