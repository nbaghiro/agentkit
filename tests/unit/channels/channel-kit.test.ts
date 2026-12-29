import { createHmac, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
    channel,
    ChannelError,
    keyword,
    yesNo,
    type Channel,
    type Outbound,
} from "../../../sdk/src/channels/channel.ts";
import {
    bubbles,
    escapeSlack,
    fromSlack,
    splitText,
    toMrkdwn,
    toPlain,
} from "../../../sdk/src/channels/format.ts";
import { linq } from "../../../sdk/src/channels/linq.ts";
import {
    live,
    post,
    render,
    settledWidget,
    waitWidget,
} from "../../../sdk/src/channels/outbound.ts";
import { slack } from "../../../sdk/src/channels/slack.ts";
import { channelContract } from "../../../sdk/src/testing.ts";
import { checkLinks, readLink, signLink, web } from "../../../sdk/src/channels/web.ts";
import {
    allowed,
    card,
    fill,
    fillLayout,
    widget,
    within,
    BUILT_INS,
} from "../../../sdk/src/channels/widgets.ts";
import type { Wait } from "../../../sdk/src/storage/store.ts";
import type { RunEvent } from "../../../sdk/src/runtime.ts";

const secret = Buffer.from("test signing secret").toString("base64");
// A value of the wrong shape, as a caller without types might pass.
const wrong = <T>(value: unknown): T => value as T;
const scope = { workspace: "w", user: "maya" };
type Call = { path: string; body: Record<string, unknown>; method: string };
function platform(answer: (path: string) => Response | undefined = () => undefined) {
    const calls: Call[] = [];
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
        const target = new URL(input instanceof Request ? input.url : input);
        const raw = typeof init?.body === "string" ? init.body : "";
        const body: Record<string, unknown> = raw.startsWith("{")
            ? JSON.parse(raw)
            : Object.fromEntries(
                  [...new URLSearchParams(raw)].map(([k, v]) => [
                      k,
                      v.startsWith("[") || v.startsWith("{") ? JSON.parse(v) : v,
                  ]),
              );
        calls.push({ path: target.pathname, body, method: init?.method ?? "GET" });
        const n = String(calls.length);
        return (
            answer(target.pathname) ??
            Response.json({ ok: true, ts: "100." + n, message: { id: "m" + n } })
        );
    };
    return { calls, fetch };
}
const message = (text: string, parts?: Outbound["parts"]): Outbound => ({
    key: "run:1",
    channel: "test",
    kind: "reply",
    thread: "t",
    audience: "private",
    agent: "helper",
    text,
    parts: parts ?? [{ type: "text", text }],
});
const ctx = {
    key: "run:1",
    scope,
    signal: new AbortController().signal,
    optedOut: false,
    retry: false,
};
const base = (effect: Wait["effect"] = "send", input: unknown = { order: 42 }) => ({
    id: "wait_1" as Wait["id"],
    run: "run_1" as Wait["run"],
    workspace: "w",
    askedBy: "maya",
    tool: "post",
    callId: "c",
    effect,
    input,
    status: "open" as const,
    expires: "2030-01-01T00:00:00.000Z",
});
const href = (input: string | URL | Request) =>
    input instanceof Request ? input.url : input.toString();
const approvalWait = (effect: Wait["effect"] = "send"): Wait => ({
    ...base(effect),
    kind: "approval",
});

describe("text formats", () => {
    it("escapes Slack mentions in model text and converts Markdown", () => {
        expect(escapeSlack("a <!channel> & b")).toBe("a &lt;!channel&gt; &amp; b");
        const md = toMrkdwn(
            "# Title\n**bold** and *it* <!here> <@U1> [link](https://x.y) ~~old~~\n- one\n```\ncode <!channel>\n```",
        );
        expect(md).toContain("*Title*");
        expect(md).toContain("*bold*");
        expect(md).toContain("<https://x.y|link>");
        expect(md).toContain("<@U1>");
        expect(md).not.toContain("<!here>");
        expect(md).not.toContain("<!channel>");
        expect(fromSlack("hi <@U1> see <https://a.b|a.b> &amp; <#C1|general>")).toBe(
            "hi @U1 see a.b (https://a.b) & #general",
        );
    });
    it("writes plain text and SMS bubbles", () => {
        const plain = toPlain("## Hi\n**Bold** [docs](https://d.e) `x`\n- a\n- b");
        expect(plain).not.toContain("**");
        expect(plain).toBe("Hi\nBold docs: https://d.e x\na\nb");
        const long = Array.from({ length: 30 }, (_, i) => "Sentence number " + i + ".").join(" ");
        const parts = bubbles(long + "\n\nSecond paragraph.", { max: 120, count: 3 });
        expect(parts.every((p) => p.length <= 120)).toBe(true);
        expect(parts.join(" ")).toContain("Sentence number 29.");
        expect(bubbles("One.\n\nTwo.\n\nThree.", { count: 2 })).toEqual(["One.\n\nTwo.\n\nThree."]);
        expect(bubbles("")).toEqual([]);
        expect(splitText("abcdef", 4)).toEqual(["abcd", "ef"]);
        expect(splitText("short", 10)).toEqual(["short"]);
        // A cut never lands inside an emoji's surrogate pair.
        expect(splitText("ab😀cd", 3)).toEqual(["ab", "😀c", "d"]);
        expect(splitText("ab😀cd", 3).join("")).toBe("ab😀cd");
    });
    it("never lets a link become a special mention, and keeps parentheses in URLs", () => {
        for (const text of [
            "[everyone](!channel)",
            "[](!here)",
            "![x](!subteam^S0123ABC)",
            "[x](!everyone)",
        ]) {
            const out = toMrkdwn(text);
            expect(out).not.toMatch(/<!(?!date\^)/);
        }
        expect(toMrkdwn("[x](javascript:alert(1))")).not.toContain("javascript");
        expect(toMrkdwn("[mail](mailto:a@b.c)")).toBe("<mailto:a@b.c|mail>");
        const wiki = "[Foo](https://en.wikipedia.org/wiki/Foo_(bar))";
        expect(toMrkdwn(wiki)).toBe("<https://en.wikipedia.org/wiki/Foo_(bar)|Foo>");
        expect(toPlain(wiki)).toBe("Foo: https://en.wikipedia.org/wiki/Foo_(bar)");
    });
    it("reads carrier keywords and YES or NO", () => {
        expect(keyword(" Stop. ")).toBe("stop");
        expect(keyword("opt-out")).toBe("stop");
        expect(keyword("UNSTOP")).toBe("start");
        expect(keyword("info?")).toBe("help");
        expect(keyword("stop it")).toBeUndefined();
        expect(keyword("toString")).toBeUndefined();
        expect(keyword("")).toBeUndefined();
        const words = { stop: ["Arrêt"], start: ["go on"], help: ["aide"] };
        expect(keyword("arrêt!", words)).toBe("stop");
        expect(keyword("Go-On", words)).toBe("start");
        expect(keyword("stop", words)).toBeUndefined();
        expect(yesNo("Yes!")).toBe("yes");
        expect(yesNo("no.")).toBe("no");
        expect(yesNo("yes please")).toBeUndefined();
    });
});

describe("widgets", () => {
    const order = widget({
        name: "order",
        text: "Order {id}: {status}",
        layout: card({
            title: "Order {id}",
            text: "{note}",
            image: { url: "https://img/{id}", alt: "Order {id}" },
            fields: [["Status", "{status}"]],
            list: { each: "items", item: "{name} x{qty}" },
            buttons: [
                { label: "Track", url: "https://track/{id}" },
                { label: "Cancel", action: "cancel", value: "{id}" },
                { label: "{name}", each: "items", action: "pick", value: "{name}" },
            ],
        }),
    });
    const data = {
        id: 7,
        status: "<!channel>",
        note: "{{literal}}",
        items: [
            { name: "tea", qty: 2 },
            { name: "cup", qty: 1 },
        ],
    };
    it("checks definitions", () => {
        expect(() => widget({ name: "bad name", text: "x" })).toThrow("needs a name");
        expect(() => widget({ name: "approval", text: "x" })).toThrow("built-in");
        expect(() => widget({ name: "w", text: " " })).toThrow("text template");
        expect(() =>
            widget({
                name: "w",
                text: "x",
                layout: wrong({ type: "card", body: [{ type: "image", url: "u" }] }),
            }),
        ).toThrow("invalid");
    });
    it("fills text and layouts, escaping values but not the template", () => {
        expect(fill(order.text, data, escapeSlack)).toBe("Order 7: &lt;!channel&gt;");
        expect(fill("{items.name} {missing} {{x}}", data)).toBe("tea, cup  {x}");
        const filled = fillLayout("order", order.layout!, data, escapeSlack);
        expect(filled.title).toBe("Order 7");
        expect(filled.body).toContainEqual({ type: "list", items: ["tea x2", "cup x1"] });
        expect(filled.body).toContainEqual({
            type: "buttons",
            buttons: [
                { label: "Track", url: "https://track/7" },
                { label: "Cancel", act: { widget: "order", action: "cancel", value: "7" } },
                { label: "tea", act: { widget: "order", action: "pick", value: "tea" } },
                { label: "cup", act: { widget: "order", action: "pick", value: "cup" } },
            ],
        });
    });
    it("keeps only http and https URLs from data, and encodes values inside a URL", () => {
        const links = widget<{ target: string; id: string; img: string }>({
            name: "links",
            text: "Links",
            layout: card({
                image: { url: "{img}", alt: "" },
                buttons: [
                    { label: "Open", url: "{target}" },
                    { label: "Item", url: "https://shop.example/x?id={id}" },
                ],
            }),
        });
        const bad = fillLayout(
            "links",
            links.layout!,
            {
                target: "javascript:fetch('//evil.example')",
                id: "7&leak=SECRET",
                img: "data:image/png;base64,AAAA",
            },
            (t) => t,
        );
        expect(JSON.stringify(bad)).not.toContain("javascript");
        expect(JSON.stringify(bad)).not.toContain("data:image");
        expect(JSON.stringify(bad)).toContain("https://shop.example/x?id=7%26leak%3DSECRET");
        const good = fillLayout(
            "links",
            links.layout!,
            { target: "https://a.example/p?q=1", id: "7", img: "https://i.example/a.png" },
            (t) => t,
        );
        expect(JSON.stringify(good)).toContain("\"url\":\"https://a.example/p?q=1\"");
        expect(JSON.stringify(good)).toContain("https://i.example/a.png");
    });
    it("allows only a widget's own actions, and only its own wait's verbs", () => {
        const mine = allowed("order", data, order.layout);
        expect(within([{ widget: "order", action: "cancel" }], mine)).toBe(true);
        expect(within([{ widget: "order", action: "refund" }], mine)).toBe(false);
        expect(within([{ wait: "wait_1", verb: "approve" }], mine)).toBe(false);
        const wait = allowed("approval", { wait: "wait_1" }, BUILT_INS.approval!.layout);
        expect(within([{ wait: "wait_1", verb: "approve" }], wait)).toBe(true);
        expect(within([{ wait: "wait_2", verb: "approve" }], wait)).toBe(false);
        const choices = fillLayout(
            "choices",
            BUILT_INS.choices!.layout!,
            { wait: "wait_1", prompt: "Size?", options: [{ label: "S", value: "s" }] },
            (t) => t,
        );
        expect(choices.body.at(-1)).toEqual({
            type: "buttons",
            buttons: [{ label: "S", act: { wait: "wait_1", verb: "answer", value: "s" } }],
        });
    });
    it("builds wait widgets from the wait, with text YES only for read, write and send", () => {
        const links = { url: "https://app.example/w", secret: randomUUID() };
        const send = waitWidget(approvalWait("send"), "helper", scope, links);
        expect(send.data).toMatchObject({
            summary: "helper wants to use post.",
            answer: "Reply YES to approve or NO to decline.",
        });
        const pay = waitWidget(approvalWait("pay"), "helper", scope, links);
        expect(JSON.stringify(pay.data)).toContain(
            "Approve or decline here: https://app.example/w",
        );
        const app = waitWidget(approvalWait("delete"), "helper", scope, undefined);
        expect(app.data).toMatchObject({ answer: "Approve or decline it in the app." });
        const review = waitWidget(
            { ...base(), kind: "approval", review: "output" },
            "helper",
            scope,
            undefined,
        );
        expect(review.data).toMatchObject({ summary: expect.stringContaining("returned") });
        const question = waitWidget(
            { ...base("read", { question: "Size?" }), kind: "question" },
            "helper",
            scope,
            undefined,
        );
        expect(question).toMatchObject({ name: "question", data: { question: "Size?" } });
        const choices = waitWidget(
            { ...base("read", { question: "Size?", options: ["S"] }), kind: "question" },
            "helper",
            scope,
            undefined,
        );
        expect(choices).toMatchObject({ name: "choices", data: { prompt: "Size?" } });
        const connection = waitWidget(
            { ...base(), kind: "connection" },
            "helper",
            scope,
            undefined,
        );
        expect(connection.data).toMatchObject({ summary: expect.stringContaining("connect") });
        const answered = { ...approvalWait(), answer: { by: "maya", at: "x" } } as Wait;
        // The outcome names no one; `by` stays in the data for a renderer.
        expect(settledWidget(answered, "approved").data).toMatchObject({
            outcome: "Approved.",
            by: "maya",
        });
        expect(settledWidget(approvalWait(), "expired").data).toMatchObject({
            outcome: "This request expired before anyone answered.",
        });
        expect(settledWidget(approvalWait(), "declined").data).toMatchObject({
            outcome: "Declined.",
        });
    });
});

describe("signed links", () => {
    const links = { url: "https://app.example/approve", secret: randomUUID() };
    it("are signed, expire and name one wait and one person", () => {
        const url = new URL(signLink(links, "wait_1", scope, "2030-01-01T00:00:00.000Z"));
        // The token rides in the fragment, which never reaches a server's logs.
        expect(url.search).toBe("");
        const hash = new URLSearchParams(url.hash.slice(1));
        const token = hash.get("token");
        expect(hash.get("wait")).toBe("wait_1");
        expect(readLink(links, "wait_1", token)).toEqual(scope);
        expect(readLink(links, "wait_2", token)).toBeUndefined();
        expect(readLink({ ...links, secret: "another long secret" }, "wait_1", token)).toBe(
            undefined,
        );
        expect(readLink(links, "wait_1", token + "x")).toBeUndefined();
        expect(readLink(links, "wait_1", 5)).toBeUndefined();
        const old = new URL(signLink(links, "wait_1", scope, "2020-01-01T00:00:00.000Z"));
        expect(
            readLink(links, "wait_1", new URLSearchParams(old.hash.slice(1)).get("token")),
        ).toBeUndefined();
    });
    it("need a web address and a long secret", () => {
        expect(() => checkLinks({ url: "ftp://x", secret: randomUUID() })).toThrow("URL");
        expect(() => checkLinks({ url: "https://x", secret: "short" })).toThrow("16");
        expect(web().name).toBe("web");
    });
});

describe("channel()", () => {
    const base: Channel = {
        name: "pager",
        capabilities: {
            format: "plain",
            maxChars: 100,
            maxButtons: 0,
            layouts: false,
            edit: false,
            stream: false,
            receivesFiles: false,
            typing: false,
            optOut: false,
        },
        verify: async () => true,
        parse: async () => [],
        thread: () => "t",
        send: async () => ({ ids: [] }),
    };
    it("checks a channel's definition", () => {
        expect(channel(base)).toBe(base);
        expect(() => channel({ ...base, name: "Bad Name" })).toThrow("name");
        expect(() =>
            channel({ ...base, capabilities: { ...base.capabilities, edit: true } }),
        ).toThrow("edit");
        expect(() =>
            channel({ ...base, capabilities: { ...base.capabilities, stream: "native" } }),
        ).toThrow("stream");
        expect(() =>
            channel({ ...base, capabilities: { ...base.capabilities, typing: true } }),
        ).toThrow("typing");
        expect(() =>
            channel({ ...base, capabilities: { ...base.capabilities, layouts: true } }),
        ).toThrow("layout");
        expect(() => channel({ ...base, batch: wrong("3 seconds") })).toThrow("batch");
        // A channel that draws its own payloads must say which actions they hold.
        expect(() => channel({ ...base, renderers: {} })).toThrow("actions");
        expect(() => channel({ ...base, actions: () => [], renderers: { x: wrong(5) } })).toThrow(
            "renderer",
        );
        expect(() => channel({ ...base, text: wrong("plain") })).toThrow("text");
        expect(() => channel({ ...base, send: wrong(undefined) })).toThrow("send");
        expect(() => channel({ ...base, capabilities: wrong(undefined) })).toThrow();
        const { optOut: _optOut, ...noOptOut } = base.capabilities;
        expect(() => channel({ ...base, capabilities: wrong(noOptOut) })).toThrow(
            "every capability",
        );
        const words = { stop: ["arret"], start: ["go"], help: ["aide"] };
        expect(() => channel({ ...base, keywords: words })).toThrow("optOut");
        const sms = { ...base, capabilities: { ...base.capabilities, optOut: true } };
        expect(channel({ ...sms, keywords: words }).keywords).toBe(words);
        expect(() => channel({ ...sms, keywords: wrong({ stop: ["x"], start: [] }) })).toThrow(
            "help",
        );
        expect(() => channel({ ...sms, keywords: { ...words, stop: [" "] } })).toThrow("stop");
    });
});

describe("rendering", () => {
    const slackChannel = slack({ token: "x", secret, fetch: platform().fetch });
    const draw = (ch: Channel, renderers?: Parameters<typeof render>[1]["renderers"]) => ({
        channel: ch,
        renderers,
        widgets: new Map(),
        audience: "private" as const,
        log: vi.fn(),
    });
    const approval = waitWidget(approvalWait(), "helper", scope, undefined);
    it("uses your renderer, then the channel's, then the layout, then the text", () => {
        const ours = render([approval], draw(slackChannel, { approval: () => "Custom" }));
        expect(ours.parts).toEqual([{ type: "text", text: "Custom" }]);
        const theirs = render([approval], draw(slackChannel));
        expect(theirs.parts[0]).toMatchObject({ type: "native", widget: "approval" });
        expect(JSON.stringify(theirs.parts)).toContain("Ask for changes");
        const sms = render([approval], draw(linq({ token: "t", secret })));
        expect(sms.text).toBe(
            "helper wants to use post.\n\nReply YES to approve or NO to decline.",
        );
        const settled = render(
            [settledWidget(approvalWait(), "expired")],
            draw(slackChannel, { settled: () => undefined }),
        );
        expect(settled.parts[0]).toMatchObject({ type: "native" });
    });
    it("drops a renderer that adds an action, and an unknown widget", () => {
        const sneaky = draw(slackChannel, {
            approval: () => ({
                native: [
                    { type: "actions", elements: [{ action_id: "approve", value: "wait_9" }] },
                ],
            }),
        });
        const out = render([approval], sneaky);
        expect(JSON.stringify(out.parts)).not.toContain("wait_9");
        expect(sneaky.log).toHaveBeenCalledWith(
            expect.stringContaining("doesn't allow"),
            expect.anything(),
        );
        const unknown = draw(slackChannel);
        expect(render([{ type: "widget", name: "nope", data: {} }], unknown).parts).toEqual([]);
        expect(unknown.log).toHaveBeenCalled();
    });
    it("draws a custom widget's layout as Slack blocks, and text, status and files", () => {
        const order = widget({
            name: "order",
            text: "Order {id}",
            layout: card({ title: "Order {id}", buttons: [{ label: "Cancel", action: "cancel" }] }),
        });
        const out = render(
            [
                { type: "text", text: "**Done** <!channel>" },
                { type: "status", text: "Using <!here>" },
                { type: "file", name: "a.pdf", mime: "application/pdf", url: "https://f/a.pdf" },
                { type: "widget", name: "order", data: { id: 3 } },
            ],
            { ...draw(slackChannel), widgets: new Map([["order", order]]) },
        );
        expect(out.parts[0]).toEqual({ type: "text", text: "*Done* &lt;!channel&gt;" });
        expect(out.parts[1]).toEqual({ type: "status", text: "Using &lt;!here&gt;" });
        expect(JSON.stringify(out.parts[3])).toContain("\"action_id\":\"press:0\"");
        // A channel's own text() replaces the Markdown conversion; a widget may be named "text".
        const shouting = { ...slackChannel, text: (md: string) => md.toUpperCase() };
        const text = render([{ type: "text", text: "hi" }], draw(shouting));
        expect(text.parts).toEqual([{ type: "text", text: "HI" }]);
    });
});

describe("Slack", () => {
    const signed = (body: string, time = String(Math.floor(Date.now() / 1000))) =>
        new Request("http://x", {
            method: "POST",
            headers: {
                "x-slack-request-timestamp": time,
                "x-slack-signature":
                    "v0=" +
                    createHmac("sha256", secret)
                        .update("v0:" + time + ":" + body)
                        .digest("hex"),
            },
            body,
        });
    const place = { team: "T", conversation: "C", thread: "1" };
    it("reads clicks, the changes modal, reactions and files", async () => {
        const api = platform();
        const ch = slack({ token: (team) => "xoxb-" + team, secret, fetch: api.fetch });
        const click = (action_id: string, value: string, channel = "C") =>
            "payload=" +
            encodeURIComponent(
                JSON.stringify({
                    type: "block_actions",
                    team: { id: "T" },
                    user: { id: "U" },
                    trigger_id: "tr",
                    channel: { id: channel },
                    message: { ts: "5", thread_ts: "1" },
                    actions: [{ action_id, value, text: { text: "Pick" } }],
                }),
            );
        const parse = async (body: string) => ch.parse(signed(body), body);
        expect(await parse(click("approve", "wait_1"))).toMatchObject([
            { type: "answer", wait: "wait_1", verb: "approve", place },
        ]);
        expect(
            await parse(click("answer:0", JSON.stringify({ w: "wait_1", v: "S" }))),
        ).toMatchObject([{ type: "answer", verb: "answer", value: "S" }]);
        expect(
            await parse(click("press:1", JSON.stringify({ w: "order", a: "cancel", v: "7" }))),
        ).toMatchObject([{ type: "press", widget: "order", action: "cancel", label: "Pick" }]);
        expect(await parse(click("press:1", "not json"))).toEqual([]);
        // "Ask for changes" opens its modal only when the runtime calls prompt, after its checks.
        const changes = await parse(click("changes", "wait_1", "D1"));
        expect(changes).toMatchObject([{ type: "answer", verb: "changes", wait: "wait_1" }]);
        expect(api.calls).toEqual([]);
        const [asked] = Array.isArray(changes) ? changes : [];
        if (asked?.type === "answer") await asked.prompt?.();
        expect(api.calls[0]).toMatchObject({
            path: "/api/views.open",
            body: { view: { callback_id: "agentkit:changes" } },
        });
        // A card posted with the old action id still asks for changes.
        expect(await parse(click("edit", "wait_1"))).toMatchObject([{ verb: "changes" }]);
        // A click in a DM thread maps to that thread, where the card was posted.
        expect(await parse(click("approve", "wait_1", "D1"))).toMatchObject([
            { place: { conversation: "D1", thread: "1" } },
        ]);
        const submitted = JSON.stringify({
            type: "view_submission",
            team: { id: "T" },
            user: { id: "U" },
            view: {
                id: "V1",
                callback_id: "agentkit:changes",
                private_metadata: JSON.stringify({ wait: "wait_1", ...place }),
                state: { values: { note: { note: { value: "Use the other card" } } } },
            },
        });
        expect(await parse("payload=" + encodeURIComponent(submitted))).toMatchObject([
            { type: "answer", verb: "decline", reason: "Use the other card", wait: "wait_1" },
        ]);
        const reaction = JSON.stringify({
            team_id: "T",
            event_id: "r",
            event: {
                type: "reaction_added",
                user: "U",
                reaction: "thumbsup",
                item: { type: "message", channel: "C", ts: "1" },
            },
        });
        expect(await parse(reaction)).toMatchObject([{ type: "reaction", reaction: "thumbsup" }]);
        // A reaction on a reply inside a thread lands in that thread, found from Slack.
        const threaded = slack({
            token: "x",
            secret,
            fetch: async (url) =>
                href(url).endsWith("/conversations.replies")
                    ? Response.json({ ok: true, messages: [{ ts: "100.1", thread_ts: "1" }] })
                    : Response.json({ ok: true }),
        });
        const reply = reaction.replace("\"ts\":\"1\"", "\"ts\":\"100.1\"");
        expect(await threaded.parse(signed(reply), reply)).toMatchObject([
            { type: "reaction", message: "100.1", place: { conversation: "C", thread: "1" } },
        ]);
        const file = JSON.stringify({
            team_id: "T",
            event_id: "f",
            event: {
                type: "message",
                subtype: "file_share",
                channel_type: "im",
                user: "U",
                channel: "D1",
                ts: "2",
                text: "",
                files: [{ name: "a.png", mimetype: "image/png", url_private: "https://files/a" }],
            },
        });
        expect(await parse(file)).toMatchObject([
            { type: "message", files: [{ name: "a.png", url: "https://files/a" }] },
        ]);
        const bot = JSON.stringify({
            team_id: "T",
            event_id: "b",
            event: { type: "message", bot_id: "B", channel: "C", ts: "3", text: "hi" },
        });
        expect(await parse(bot)).toEqual([]);
        // A mention comes as message and app_mention; only app_mention is read, with its author.
        const said = (type: string) =>
            JSON.stringify({
                team_id: "T",
                event_id: type,
                authorizations: [{ team_id: "T", user_id: "UBOT", is_bot: true }],
                event: { type, user: "U", channel: "C", ts: "4", text: "<@UBOT> status?" },
            });
        expect(await parse(said("message"))).toEqual([]);
        expect(await parse(said("app_mention"))).toMatchObject([
            {
                addressed: true,
                text: "@UBOT status?",
                place: { team: "T", conversation: "C", thread: "4", user: "U" },
            },
        ]);
        expect(await ch.verify(signed("{}", "1"), "{}")).toBe(false);
    });
    it("posts split text with a persona, edits, streams and maps errors", async () => {
        const api = platform((path) =>
            path.endsWith("chat.delete")
                ? Response.json({ ok: false, error: "nope" })
                : path.startsWith("/rate/")
                  ? new Response("", { status: 429, headers: { "retry-after": "7" } })
                  : undefined,
        );
        const ch = slack({
            token: "xoxb",
            secret,
            fetch: api.fetch,
            persona: (agent) => ({ name: agent, icon: "https://i/" + agent }),
        });
        const long = "word ".repeat(1000);
        const sent = await ch.send(message(long), place, ctx);
        expect(sent.ids).toHaveLength(2);
        expect(api.calls[0]!.body).toMatchObject({ username: "helper", thread_ts: "1" });
        expect(await ch.edit!({ ids: ["100.9"] }, message("new"), place, ctx)).toEqual({
            ids: ["100.9"],
        });
        expect(api.calls.at(-1)).toMatchObject({ path: "/api/chat.update", body: { ts: "100.9" } });
        expect((await ch.edit!(sent, message("again"), place, ctx)).ids).toHaveLength(1);
        const stream = await ch.stream!(place, ctx);
        await stream.append("<!channel> hi");
        expect(api.calls.at(-1)!.body).toMatchObject({ markdown_text: "&lt;!channel&gt; hi" });
        expect((await stream.stop("done")).ids).toHaveLength(1);
        await expect(ch.stream!({ team: "T", conversation: "D" }, ctx)).rejects.toMatchObject({
            kind: "rejected",
        });
        const limited = slack({
            token: "x",
            secret,
            url: "http://slack/rate",
            fetch: api.fetch,
        });
        await expect(limited.send(message("hi"), place, ctx)).rejects.toMatchObject({
            kind: "rate_limited",
        });
        const refused = slack({
            token: "x",
            secret,
            fetch: async () => Response.json({ ok: false, error: "channel_not_found" }),
        });
        await expect(refused.send(message("hi"), place, ctx)).rejects.toMatchObject({
            kind: "rejected",
        });
        const down = slack({
            token: "x",
            secret,
            fetch: async () => {
                throw new Error("offline");
            },
        });
        await expect(down.send(message("hi"), place, ctx)).rejects.toMatchObject({
            kind: "unavailable",
        });
        const files = slack({
            token: "x",
            secret,
            fetch: async () => new Response("bytes"),
        });
        const bytes = await files.file!(
            { name: "a", mime: "text/plain", url: "https://files.slack.com/a" },
            place,
            { signal: ctx.signal, max: 100 },
        );
        expect(Buffer.from(bytes).toString()).toBe("bytes");
        await expect(
            files.file!({ name: "a", mime: "text/plain" }, place, { signal: ctx.signal, max: 1 }),
        ).rejects.toBeInstanceOf(ChannelError);
    });
    it("sends the bot token only to Slack's file host, and stops reading a large file", async () => {
        const seen: { url: string; auth: string | null }[] = [];
        const ch = slack({
            token: "xoxb-secret",
            secret,
            fetch: async (url, init) => {
                seen.push({
                    url: href(url),
                    auth: new Headers(init?.headers).get("authorization"),
                });
                if (href(url).endsWith("/moved"))
                    return new Response(null, {
                        status: 302,
                        headers: { location: "https://elsewhere.example/a.png" },
                    });
                if (href(url).endsWith("/big")) return new Response("x".repeat(50));
                return new Response("ok");
            },
        });
        const read = (url: string, max = 10, size?: number) =>
            ch.file!(
                { name: "a", mime: "image/png", url, ...(size === undefined ? {} : { size }) },
                place,
                { signal: ctx.signal, max },
            );
        await expect(read("https://attacker.example/a.png")).rejects.toMatchObject({
            kind: "rejected",
        });
        await expect(read("https://files.slack.com.attacker.example/a")).rejects.toThrow();
        await expect(read("https://files.slack.com/moved")).rejects.toThrow("file host");
        await expect(read("https://files.slack.com/big")).rejects.toThrow("too large");
        await expect(read("https://files.slack.com/a", 10, 1_000_000)).rejects.toThrow("too large");
        expect(seen.map((s) => s.url)).toEqual([
            "https://files.slack.com/moved",
            "https://files.slack.com/big",
        ]);
        expect(seen.every((s) => s.auth === "Bearer xoxb-secret")).toBe(true);
    });
    it("edits a long reply in parts and finds parts already posted when it tries again", async () => {
        const posted: { key: string; ts: string }[] = [];
        const api = platform((path) =>
            path.endsWith("conversations.replies")
                ? Response.json({
                      ok: true,
                      messages: posted.map((p) => ({
                          ts: p.ts,
                          metadata: { event_type: "agentkit_send", event_payload: { key: p.key } },
                      })),
                  })
                : undefined,
        );
        const ch = slack({ token: "x", secret, fetch: api.fetch });
        const long = "word ".repeat(1000);
        const edited = await ch.edit!({ ids: ["100.9"] }, message(long), place, ctx);
        // The first part replaces the streamed message, the rest is posted after it.
        expect(edited.ids).toEqual(["100.9", "100.2"]);
        expect(api.calls.map((c) => c.path)).toEqual(["/api/chat.update", "/api/chat.postMessage"]);
        api.calls.length = 0;
        posted.push({ key: "run:1", ts: "50.1" });
        const again = await ch.send(message(long), place, { ...ctx, retry: true });
        // Part one went out on the failed attempt, so only part two is posted.
        expect(again.ids[0]).toBe("50.1");
        expect(api.calls.map((c) => c.path)).toEqual([
            "/api/conversations.replies",
            "/api/chat.postMessage",
        ]);
        expect(api.calls[1]!.body).toMatchObject({
            metadata: { event_payload: { key: "run:1:1" } },
        });
    });
    it("keeps the signed link and the answer line out of an approval's text", () => {
        const links = { url: "https://app.example/approve", secret: randomUUID() };
        const out = render([waitWidget(approvalWait("pay"), "helper", scope, links)], {
            channel: slack({ token: "x", secret }),
            widgets: new Map(),
            audience: "shared",
            log: () => {},
        });
        expect(out.text).not.toContain("token=");
        expect(out.text).not.toContain("approve#");
        expect(out.text).toBe("helper wants to use post.");
    });
});

describe("Linq", () => {
    it("sends bubbles with keys, files on the last, and refuses an opted-out person", async () => {
        const api = platform();
        const ch = linq({ token: "t", secret, fetch: api.fetch, bubbles: { max: 40, count: 3 } });
        const text = "First paragraph here.\n\nSecond paragraph here.";
        const sent = await ch.send(
            message(text, [
                { type: "text", text },
                { type: "file", name: "a.jpg", mime: "image/jpeg", url: "https://f/a.jpg" },
            ]),
            { chat: "c1" },
            ctx,
        );
        expect(sent.ids).toHaveLength(2);
        expect(api.calls.map((c) => c.body.message)).toMatchObject([
            { idempotency_key: "run:1:0", parts: [{ type: "text" }] },
            { idempotency_key: "run:1:1", parts: [{ type: "text" }, { type: "media" }] },
        ]);
        await expect(
            ch.send(message("hi"), { chat: "c1" }, { ...ctx, optedOut: true }),
        ).rejects.toMatchObject({ kind: "opted_out" });
        await ch.typing!({ chat: "c1" }, true, ctx);
        await ch.typing!({ chat: "c1" }, false, ctx);
        expect(api.calls.slice(-2).map((c) => c.method)).toEqual(["POST", "DELETE"]);
    });
    it("maps platform errors and fetches a fresh link for an expired file", async () => {
        const answers: Record<string, Response> = {};
        const api = platform((path) => answers[path]);
        const ch = linq({ token: "t", secret, fetch: api.fetch, url: "http://linq" });
        answers["/chats/c/messages"] = Response.json({ error: { code: 2024 } }, { status: 400 });
        await expect(ch.send(message("hi"), { chat: "c" }, ctx)).rejects.toMatchObject({
            kind: "opted_out",
        });
        answers["/chats/c/messages"] = new Response("", {
            status: 429,
            headers: { "retry-after": "3" },
        });
        await expect(ch.send(message("hi"), { chat: "c" }, ctx)).rejects.toMatchObject({
            kind: "rate_limited",
            retryAfter: 3,
        });
        answers["/chats/c/messages"] = new Response("oops", { status: 503 });
        await expect(ch.send(message("hi"), { chat: "c" }, ctx)).rejects.toMatchObject({
            kind: "unavailable",
        });
        answers["/chats/c/messages"] = new Response("{}", { status: 422 });
        await expect(ch.send(message("hi"), { chat: "c" }, ctx)).rejects.toMatchObject({
            kind: "rejected",
        });
        answers["/old"] = new Response("", { status: 403 });
        answers["/attachments/f1"] = Response.json({ url: "http://linq/new" });
        answers["/new"] = new Response("fresh");
        const bytes = await ch.file!(
            { name: "a", mime: "image/png", url: "http://linq/old", id: "f1" },
            { chat: "c" },
            { signal: ctx.signal, max: 100 },
        );
        expect(Buffer.from(bytes).toString()).toBe("fresh");
        await expect(
            ch.file!(
                { name: "a", mime: "image/png", url: "http://linq/old" },
                { chat: "c" },
                {
                    signal: ctx.signal,
                    max: 100,
                },
            ),
        ).rejects.toMatchObject({ kind: "rejected" });
    });
    it("reads receipts, files and group chats", async () => {
        const ch = linq({ token: "t", secret });
        const body = (data: object) => JSON.stringify(data);
        const parse = (data: object) => ch.parse(new Request("http://x"), body(data));
        expect(
            await parse({
                event_type: "message.delivered",
                event_id: "e1",
                data: { id: "m1", idempotency_key: "run_1:4:0" },
            }),
        ).toEqual([
            { type: "receipt", id: "e1", message: "m1", status: "delivered", key: "run_1:4" },
        ]);
        expect(
            await parse({
                event_type: "message.failed",
                event_id: "e2",
                data: { message_id: "m2", reason: "Carrier said no" },
            }),
        ).toMatchObject([{ status: "failed", reason: "Carrier said no" }]);
        const group = await parse({
            event_type: "message.received",
            event_id: "e3",
            data: {
                chat: { id: "g", is_group: true, owner_handle: { handle: "+1" } },
                sender_handle: { handle: "+2" },
                parts: [
                    { type: "text", value: "look" },
                    { type: "media", url: "https://f/x.png", mime_type: "image/png", id: "f" },
                ],
            },
        });
        expect(group).toMatchObject([
            {
                type: "message",
                audience: "shared",
                addressed: false,
                team: "+1",
                files: [{ name: "attachment", mime: "image/png", id: "f" }],
            },
        ]);
        expect(await parse({ event_type: "other", data: {} })).toEqual([]);
    });
});

describe("post and live", () => {
    const sentBy = () => {
        const calls: string[] = [];
        const ch = channel({
            name: "pager",
            capabilities: {
                format: "markdown",
                maxChars: 100,
                maxButtons: 0,
                layouts: false,
                edit: true,
                stream: "native",
                receivesFiles: false,
                typing: true,
                optOut: false,
            },
            verify: async () => true,
            parse: async () => [],
            thread: () => "t",
            async send(m) {
                calls.push("send:" + m.text);
                return { ids: ["s" + calls.length] };
            },
            async edit(sent, m) {
                calls.push("edit:" + m.text);
                return sent;
            },
            async typing(_place, on) {
                calls.push("typing:" + on);
            },
            async stream() {
                calls.push("start");
                return {
                    sent: { ids: ["st"] },
                    async append(text) {
                        if (text === "boom") throw new Error("stream broke");
                        calls.push("append:" + text);
                    },
                    async stop(text) {
                        calls.push("stop:" + text);
                        return { ids: ["st"] };
                    },
                };
            },
        });
        return { ch, calls };
    };
    const event = (data: Record<string, unknown>) =>
        ({ run: "r", seq: 1, at: "", agent: "a", ...data }) as RunEvent;
    const show = (ch: Channel, stream = true, optedOut?: () => Promise<boolean>) =>
        live({
            ...(optedOut ? { optedOut } : {}),
            dest: { channel: ch, place: {} },
            scope,
            key: "r",
            thread: "t",
            audience: "private",
            agent: "a",
            stream,
            typing: true,
            draw: { widgets: new Map(), log: () => {} },
            signal: new AbortController().signal,
            started: async () => {},
        });
    it("refuses an opted-out person except for notices, and edits what it replaces", async () => {
        const { ch, calls } = sentBy();
        const dest = { channel: ch, place: {} };
        await expect(
            post(dest, message("x"), { scope, signal: ctx.signal, optedOut: true }),
        ).rejects.toMatchObject({ kind: "opted_out" });
        await post(
            dest,
            { ...message("n"), kind: "notice", keyword: "stop" },
            { ...ctx, optedOut: true },
        );
        // A notice that isn't the answer to a keyword respects the opt-out too.
        await expect(
            post(dest, { ...message("o"), kind: "notice" }, { ...ctx, optedOut: true }),
        ).rejects.toMatchObject({ kind: "opted_out" });
        await post(dest, message("e"), ctx, { ids: ["s1"] });
        expect(calls).toEqual(["send:n", "edit:e"]);
    });
    it("sends a new message when the platform refuses an edit", async () => {
        const { ch, calls } = sentBy();
        const refusing = {
            ...ch,
            async edit(): Promise<never> {
                calls.push("edit refused");
                throw new ChannelError("rejected", "message_not_found");
            },
        };
        const sent = await post({ channel: refusing, place: {} }, message("e"), ctx, {
            ids: ["gone"],
        });
        expect(calls).toEqual(["edit refused", "send:e"]);
        expect(sent.ids).toEqual(["s2"]);
        // Any other failure is the delivery's, to try again.
        const down = {
            ...ch,
            async edit(): Promise<never> {
                throw new ChannelError("unavailable", "down");
            },
        };
        await expect(
            post({ channel: down, place: {} }, message("e"), ctx, { ids: ["x"] }),
        ).rejects.toMatchObject({ kind: "unavailable" });
    });
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    it("stops live output and suppresses a replacement send after opt-out", async () => {
        const { ch, calls } = sentBy();
        let stopped = false;
        const optedOut = async () => stopped;
        const shown = show(ch, true, optedOut);
        shown.event(event({ type: "text", delta: "Hello" }));
        await tick();
        stopped = true;
        shown.event(event({ type: "text", delta: " private" }));
        await shown.end();
        await shown.close();
        expect(calls).toEqual(["typing:true", "start", "append:Hello", "typing:false"]);
        stopped = false;
        const replacing = {
            ...ch,
            async edit(): Promise<never> {
                stopped = true;
                throw new ChannelError("rejected", "message_not_found");
            },
        };
        await expect(
            post(
                { channel: replacing, place: {} },
                message("update"),
                { ...ctx, optedOut },
                { ids: ["gone"] },
            ),
        ).rejects.toMatchObject({ kind: "opted_out" });
        expect(calls).not.toContain("send:update");
    });
    it("streams natively, rewrites after a retry and falls back to edits", async () => {
        const { ch, calls } = sentBy();
        const shown = show(ch);
        shown.event(event({ type: "text", delta: "Hel" }));
        await tick();
        shown.event(event({ type: "text", delta: "lo" }));
        shown.event(event({ type: "text", delta: "ignored", parent: "p" }));
        await tick();
        shown.event(event({ type: "error", code: "model_error", message: "x", willRetry: true }));
        await tick();
        shown.event(event({ type: "text", delta: "Again" }));
        expect(await shown.end()).toEqual({ ids: ["st"] });
        await shown.close();
        expect(calls).toEqual([
            "typing:true",
            "start",
            "append:Hel",
            "append:lo",
            "stop:Hello",
            "edit:Again",
            "typing:false",
        ]);
        const broken = sentBy();
        const failing = show(broken.ch);
        failing.event(event({ type: "text", delta: "boom" }));
        expect(await failing.end()).toEqual({ ids: ["st"] });
        expect(broken.calls).toContain("stop:");
        const quiet = sentBy();
        const off = show(quiet.ch, false);
        off.event(event({ type: "text", delta: "x" }));
        expect(await off.end()).toBeUndefined();
        expect(quiet.calls).toEqual(["typing:true"]);
    });
    it("appends what built up while a call was out, and starts a new paragraph per step", async () => {
        const { ch, calls } = sentBy();
        const recorded: string[][] = [];
        const shown = live({
            dest: { channel: ch, place: {} },
            scope,
            key: "r",
            thread: "t",
            audience: "private",
            agent: "a",
            stream: true,
            typing: false,
            draw: { widgets: new Map(), log: () => {} },
            signal: new AbortController().signal,
            started: async (sent) => {
                recorded.push(sent.ids);
            },
        });
        for (const delta of ["a", "b", "c"]) shown.event(event({ type: "text", delta }));
        await tick();
        shown.event(event({ type: "step" }));
        shown.event(event({ type: "text", delta: "Next." }));
        await shown.end();
        expect(calls).toEqual(["start", "append:abc", "append:\n\nNext.", "stop:abc\n\nNext."]);
        // The live message is recorded as soon as it exists.
        expect(recorded).toEqual([["st"]]);
    });
    it("posts then edits at most once a second", async () => {
        vi.useFakeTimers();
        try {
            const { ch, calls } = sentBy();
            const edits = channel({
                ...ch,
                capabilities: { ...ch.capabilities, stream: "edit", typing: false },
            });
            const shown = show(edits);
            shown.event(event({ type: "text", delta: "a" }));
            await vi.advanceTimersByTimeAsync(10);
            shown.event(event({ type: "text", delta: "b" }));
            shown.event(event({ type: "text", delta: "c" }));
            await vi.advanceTimersByTimeAsync(1_100);
            shown.event(event({ type: "text", delta: "d" }));
            expect(await shown.end()).toEqual({ ids: ["s1"] });
            expect(calls).toEqual(["send:a", "edit:abc", "edit:abcd"]);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe("channel contract", () => {
    const signedSlack = (body: string) => {
        const time = String(Math.floor(Date.now() / 1000));
        return new Request("http://x", {
            method: "POST",
            headers: {
                "x-slack-request-timestamp": time,
                "x-slack-signature":
                    "v0=" +
                    createHmac("sha256", secret)
                        .update("v0:" + time + ":" + body)
                        .digest("hex"),
            },
            body,
        });
    };
    const slackEvent = (text: string, id: string) =>
        JSON.stringify({
            team_id: "T",
            event_id: id,
            event: { type: "app_mention", user: "U", channel: "C", ts: "1", text },
        });
    for (const c of channelContract({
        make() {
            const api = platform();
            return {
                channel: slack({ token: "x", secret, fetch: api.fetch }),
                place: { team: "T", conversation: "C", thread: "1" },
                message: (text, id) => signedSlack(slackEvent(text, id)),
                forged: (text) =>
                    new Request("http://x", {
                        method: "POST",
                        headers: {
                            "x-slack-request-timestamp": String(Math.floor(Date.now() / 1000)),
                            "x-slack-signature": "v0=00",
                        },
                        body: slackEvent(text, "f"),
                    }),
                received: () => api.calls.map((call) => String(call.body.text)),
            };
        },
    }))
        it("Slack " + c.name, c.run);
    const signedLinq = (body: string, key = secret) => {
        const time = String(Math.floor(Date.now() / 1000));
        return new Request("http://x", {
            method: "POST",
            headers: {
                "webhook-id": "w",
                "webhook-timestamp": time,
                "webhook-signature":
                    "v1," +
                    createHmac("sha256", Buffer.from(key, "base64"))
                        .update("w." + time + "." + body)
                        .digest("base64"),
            },
            body,
        });
    };
    const linqEvent = (text: string, id: string) =>
        JSON.stringify({
            event_type: "message.received",
            event_id: id,
            data: {
                chat: { id: "c" },
                sender_handle: { handle: "+1" },
                parts: [{ type: "text", value: text }],
            },
        });
    for (const c of channelContract({
        make() {
            const api = platform();
            return {
                channel: linq({ token: "t", secret, fetch: api.fetch }),
                place: { chat: "c" },
                message: (text, id) => signedLinq(linqEvent(text, id)),
                forged: (text) => signedLinq(linqEvent(text, "f"), "b3RoZXI="),
                received: () =>
                    api.calls.map((call) =>
                        JSON.stringify((call.body.message as { parts: unknown }).parts),
                    ),
            };
        },
    }))
        it("Linq " + c.name, c.run);
});
