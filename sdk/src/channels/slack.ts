import { createHmac, timingSafeEqual } from "node:crypto";
import {
    channel,
    ChannelError,
    readCapped,
    type Action,
    type Channel,
    type FileRef,
    type Incoming,
    type Json,
    type Outbound,
} from "./channel.ts";
import { escapeSlack, fromSlack, splitText } from "./format.ts";
import type { FilledCard } from "./widgets.ts";

// `conversation` is Slack's channel or DM id. `user` is the person whose message started the
// thread, whom Slack streams a reply to.
export type SlackPlace = { team: string; conversation: string; thread?: string; user?: string };
export type SlackOptions = {
    // The bot token, or a function that returns the token for a team (several workspaces).
    token: string | ((team: string) => string | Promise<string>);
    // The app's signing secret.
    secret: string;
    // The name and picture each agent posts with. Needs the chat:write.customize scope.
    persona?: (agent: string) => { name: string; icon?: string } | undefined;
    // Native streaming with chat.startStream, falling back to edits where Slack refuses it.
    // Default "native"; "edit" posts and edits, false sends once at the end.
    stream?: "native" | "edit" | false;
    // The Web API's address. Default https://slack.com/api. The bot token goes to it and to
    // files.slack.com, and to no other host.
    url?: string;
    fetch?: typeof fetch;
};
type Fields = Record<string, unknown>;
const isFields = (v: unknown): v is Fields =>
    typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const need = (v: unknown) => {
    const s = str(v);
    if (!s) throw new ChannelError("rejected", "The event is missing a field");
    return s;
};
// The metadata a sent message carries, with its key, so a retried post finds what went out.
export const SLACK_SEND = "agentkit_send";
// Slack serves the files people share, and the bot token goes nowhere else.
const FILE_HOST = "files.slack.com";
const CHANGES = "agentkit:changes";
const NOTE = "note";

// Slack's v0 signature over the timestamp and raw body, within five minutes.
export function verifySlack(request: Request, secret: string, body: string) {
    const timestamp = request.headers.get("x-slack-request-timestamp");
    if (!secret || !timestamp || !/^\d+$/.test(timestamp)) return false;
    if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
    const expected = Buffer.from(
        "v0=" +
            createHmac("sha256", secret)
                .update("v0:" + timestamp + ":" + body)
                .digest("hex"),
    );
    const given = Buffer.from(request.headers.get("x-slack-signature") ?? "");
    return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The Slack channel: Events API and interactivity, Block Kit cards, edits and streaming. */
export function slack(options: SlackOptions): Channel<SlackPlace> {
    const base = (options.url ?? "https://slack.com/api").replace(/\/+$/, "");
    const request = options.fetch ?? fetch;
    const token = async (team: string) =>
        typeof options.token === "function" ? options.token(team) : options.token;
    async function call(team: string, method: string, fields: Fields, signal?: AbortSignal) {
        const form = new URLSearchParams();
        for (const [key, value] of Object.entries(fields))
            if (value !== undefined)
                form.set(key, typeof value === "string" ? value : JSON.stringify(value));
        let response: Response;
        try {
            response = await request(base + "/" + method, {
                method: "POST",
                headers: {
                    "content-type": "application/x-www-form-urlencoded; charset=utf-8",
                    authorization: "Bearer " + (await token(team)),
                },
                body: form.toString(),
                signal: signal
                    ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
                    : AbortSignal.timeout(10_000),
            });
        } catch (error) {
            throw new ChannelError("unavailable", `Slack ${method} failed`, { cause: error });
        }
        if (response.status === 429) {
            const wait = Number(response.headers.get("retry-after"));
            throw new ChannelError("rate_limited", `Slack ${method} was rate limited`, {
                ...(wait > 0 ? { retryAfter: wait } : {}),
            });
        }
        let data: unknown;
        try {
            data = await response.json();
        } catch {
            throw new ChannelError("unavailable", `Slack ${method} answered ${response.status}`);
        }
        if (!isFields(data) || data.ok !== true) {
            const code = isFields(data) ? String(data.error) : "unknown";
            const kind =
                response.status >= 500 || code === "internal_error" ? "unavailable" : "rejected";
            throw new ChannelError(kind, `Slack ${method} failed: ${code}`);
        }
        return data;
    }
    const where = (place: SlackPlace) => ({
        channel: place.conversation,
        ...(place.thread ? { thread_ts: place.thread } : {}),
    });
    function blocksOf(message: Outbound): Json[] | undefined {
        if (message.parts.every((p) => p.type === "text")) return undefined;
        return message.parts.flatMap((p): Json[] => {
            switch (p.type) {
                case "text":
                    return splitText(p.text, 2900).map((t) => section(t));
                case "native":
                    return Array.isArray(p.native) ? p.native : [p.native];
                case "file":
                    return [section(`<${escapeSlack(p.url)}|${escapeSlack(p.name)}>`)];
                case "status":
                    return [context(p.text)];
            }
        });
    }
    // The parts of a send already posted, by part key, found by the metadata each post carries.
    async function posted(place: SlackPlace, signal: AbortSignal) {
        const found = new Map<string, string>();
        try {
            const data = await call(
                place.team,
                place.thread ? "conversations.replies" : "conversations.history",
                {
                    channel: place.conversation,
                    ...(place.thread ? { ts: place.thread } : {}),
                    limit: "100",
                    include_all_metadata: "true",
                },
                signal,
            );
            for (const m of Array.isArray(data.messages) ? data.messages : []) {
                if (!isFields(m) || !isFields(m.metadata)) continue;
                const payload = m.metadata.event_payload;
                if (m.metadata.event_type !== SLACK_SEND || !isFields(payload)) continue;
                const key = str(payload.key);
                const ts = str(m.ts);
                if (key && ts) found.set(key, ts);
            }
        } catch (error) {
            if (signal.aborted) throw error;
        }
        return found;
    }
    async function post(
        message: Outbound,
        place: SlackPlace,
        signal: AbortSignal,
        retry = false,
        from = 0,
    ) {
        const persona = message.agent ? options.persona?.(message.agent) : undefined;
        const blocks = blocksOf(message);
        const texts = blocks ? [message.text.slice(0, 3000)] : splitText(message.text, 3900);
        const before = retry ? await posted(place, signal) : new Map<string, string>();
        const ids: string[] = [];
        for (const [i, text] of texts.entries()) {
            if (i < from) continue;
            const key = message.key + (i ? ":" + i : "");
            const earlier = before.get(key);
            if (earlier) {
                ids.push(earlier);
                continue;
            }
            const posted = await call(
                place.team,
                "chat.postMessage",
                {
                    ...where(place),
                    text,
                    ...(blocks ? { blocks } : {}),
                    ...(persona
                        ? {
                              username: persona.name,
                              ...(persona.icon ? { icon_url: persona.icon } : {}),
                          }
                        : {}),
                    metadata: { event_type: SLACK_SEND, event_payload: { key } },
                    unfurl_links: "false",
                    unfurl_media: "false",
                },
                signal,
            );
            ids.push(need(posted.ts));
        }
        return { ids };
    }
    // A button's action_id and value, as `actions` and `parse` read them back.
    function encode(act: Action, i: number) {
        if ("widget" in act)
            return {
                action_id: "press:" + i,
                value: JSON.stringify({ w: act.widget, a: act.action, v: act.value }),
            };
        if (act.verb === "answer")
            return {
                action_id: "answer:" + i,
                value: JSON.stringify({ w: act.wait, v: act.value }),
            };
        return { action_id: act.verb, value: act.wait };
    }
    function decode(actionId: string, value: string): Action | undefined {
        if (actionId === "approve" || actionId === "decline" || actionId === "changes")
            return { wait: value, verb: actionId };
        // Cards posted before "Ask for changes" was named "changes".
        if (actionId === "edit") return { wait: value, verb: "changes" };
        let data: unknown;
        try {
            data = JSON.parse(value);
        } catch {
            return undefined;
        }
        if (!isFields(data)) return undefined;
        const v = typeof data.v === "string" ? { value: data.v } : {};
        if (actionId.startsWith("answer:") && typeof data.w === "string")
            return { wait: data.w, verb: "answer", ...v };
        if (
            actionId.startsWith("press:") &&
            typeof data.w === "string" &&
            typeof data.a === "string"
        )
            return { widget: data.w, action: data.a, ...v };
        return undefined;
    }
    function button(label: string, act: Action, i: number, style?: string): Json {
        return {
            type: "button",
            text: { type: "plain_text", text: label.slice(0, 75) },
            ...encode(act, i),
            ...(style ? { style } : {}),
        };
    }
    function layout(card: FilledCard): Json {
        const blocks: Json[] = [];
        if (card.title) blocks.push(section("*" + card.title + "*"));
        let i = 0;
        for (const node of card.body) {
            switch (node.type) {
                case "text":
                    if (node.text) blocks.push(section(node.text));
                    break;
                case "fields":
                    if (node.fields.length)
                        blocks.push({
                            type: "section",
                            fields: node.fields.slice(0, 10).map((f) => ({
                                type: "mrkdwn",
                                text: `*${f.label}*\n${f.value || " "}`,
                            })),
                        });
                    break;
                case "list":
                    if (node.items.length)
                        blocks.push(section(node.items.map((t) => "• " + t).join("\n")));
                    break;
                case "image":
                    blocks.push({ type: "image", image_url: node.url, alt_text: node.alt || " " });
                    break;
                case "buttons":
                    if (node.buttons.length)
                        blocks.push({
                            type: "actions",
                            elements: node.buttons.slice(0, 25).map((b) =>
                                "url" in b
                                    ? {
                                          type: "button",
                                          text: { type: "plain_text", text: b.label.slice(0, 75) },
                                          url: b.url,
                                      }
                                    : button(b.label, b.act, i++),
                            ),
                        });
                    break;
            }
        }
        return blocks;
    }
    const expiry = (iso: string) => {
        const at = Date.parse(iso);
        return Number.isFinite(at)
            ? `<!date^${Math.floor(at / 1000)}^{date_short_pretty} at {time}|${escapeSlack(iso)}>`
            : escapeSlack(iso);
    };
    const field = (data: Json, key: string) =>
        isFields(data) && typeof data[key] === "string" ? data[key] : "";
    return channel<SlackPlace>({
        name: "slack",
        capabilities: {
            format: "mrkdwn",
            maxChars: 3900,
            maxButtons: 25,
            layouts: true,
            edit: true,
            stream: options.stream ?? "native",
            receivesFiles: true,
            typing: false,
            optOut: false,
        },
        verify: (req, body) => verifySlack(req, options.secret, body),
        async parse(_request, body) {
            const raw: unknown = JSON.parse(
                body.startsWith("payload=")
                    ? (new URLSearchParams(body).get("payload") ?? "")
                    : body,
            );
            if (!isFields(raw)) throw new ChannelError("rejected", "Not an event");
            if (raw.type === "url_verification")
                return Response.json({ challenge: need(raw.challenge) });
            if (raw.type === "block_actions") return actions(raw);
            if (raw.type === "view_submission") return submission(raw);
            const e = raw.event;
            if (!isFields(e)) return [];
            const team = need(raw.team_id);
            if (e.type === "reaction_added" && isFields(e.item) && e.item.type === "message") {
                const channelId = need(e.item.channel);
                const ts = need(e.item.ts);
                return [
                    {
                        type: "reaction",
                        id: need(raw.event_id),
                        team,
                        sender: need(e.user),
                        place: {
                            team,
                            conversation: channelId,
                            ...(channelId.startsWith("D")
                                ? {}
                                : { thread: await root(team, channelId, ts) }),
                        },
                        message: ts,
                        reaction: need(e.reaction),
                    },
                ];
            }
            if (e.bot_id || (e.subtype && e.subtype !== "file_share")) return [];
            if (e.type !== "message" && e.type !== "app_mention") return [];
            const direct = e.channel_type === "im";
            // Slack sends a mention in a channel twice, as message and as app_mention. The
            // app_mention starts the run, so the message copy is dropped rather than recorded.
            const auth: unknown = Array.isArray(raw.authorizations) ? raw.authorizations[0] : {};
            const bot = isFields(auth) ? str(auth.user_id) : undefined;
            if (
                e.type === "message" &&
                !direct &&
                bot &&
                typeof e.text === "string" &&
                e.text.includes("<@" + bot + ">")
            )
                return [];
            const channelId = need(e.channel);
            const files: FileRef[] = (Array.isArray(e.files) ? e.files : [])
                .filter(isFields)
                .flatMap((f) =>
                    str(f.url_private)
                        ? [
                              {
                                  name: str(f.name) ?? "file",
                                  mime: str(f.mimetype) ?? "application/octet-stream",
                                  url: need(f.url_private),
                                  ...(str(f.id) ? { id: need(f.id) } : {}),
                                  ...(typeof f.size === "number" ? { size: f.size } : {}),
                              },
                          ]
                        : [],
                );
            const text = fromSlack(typeof e.text === "string" ? e.text : "");
            if (!text && !files.length) return [];
            const ts = str(e.thread_ts) ?? (direct ? undefined : need(e.ts));
            return [
                {
                    type: "message",
                    id: need(raw.event_id),
                    team,
                    sender: need(e.user),
                    place: {
                        team,
                        conversation: channelId,
                        ...(ts ? { thread: ts } : {}),
                        ...(direct ? {} : { user: need(e.user) }),
                    },
                    audience: direct ? "private" : "shared",
                    addressed: direct || e.type === "app_mention",
                    text,
                    ...(files.length ? { files } : {}),
                },
            ];
        },
        thread: (place) => place.team + ":" + place.conversation + ":" + (place.thread ?? "dm"),
        async send(message, place, ctx) {
            return post(message, place, ctx.signal, ctx.retry);
        },
        // Edits the earlier message part by part. A reply longer than one message keeps the first
        // part in the earlier message and posts the rest, and parts no longer needed are deleted.
        async edit(sent, message, place, ctx) {
            const [ts] = sent.ids;
            if (!ts) return post(message, place, ctx.signal, ctx.retry);
            const blocks = blocksOf(message);
            const texts = blocks ? [message.text.slice(0, 3000)] : splitText(message.text, 3900);
            const ids: string[] = [];
            for (const [i, text] of texts.entries()) {
                const old = sent.ids[i];
                if (!old) {
                    const rest = await post(message, place, ctx.signal, ctx.retry, i);
                    ids.push(...rest.ids);
                    break;
                }
                await call(
                    place.team,
                    "chat.update",
                    {
                        channel: place.conversation,
                        ts: old,
                        text,
                        blocks: blocks ?? [],
                    },
                    ctx.signal,
                );
                ids.push(old);
            }
            for (const old of sent.ids.slice(texts.length))
                await call(
                    place.team,
                    "chat.delete",
                    { channel: place.conversation, ts: old },
                    ctx.signal,
                ).catch((error: unknown) => {
                    if (ctx.signal.aborted) throw error;
                });
            return { ids };
        },
        async stream(place, ctx) {
            if (!place.thread)
                throw new ChannelError("rejected", "Slack streams only into a thread");
            const channelId = place.conversation;
            const started = await call(
                place.team,
                "chat.startStream",
                {
                    channel: channelId,
                    thread_ts: place.thread,
                    // Slack needs both recipients to stream in a channel.
                    recipient_team_id: place.team,
                    ...(place.user ? { recipient_user_id: place.user } : {}),
                },
                ctx.signal,
            );
            const ts = need(started.ts);
            return {
                sent: { ids: [ts] },
                async append(text) {
                    await call(
                        place.team,
                        "chat.appendStream",
                        { channel: channelId, ts, markdown_text: escapeSlack(text) },
                        ctx.signal,
                    );
                },
                async stop() {
                    await call(
                        place.team,
                        "chat.stopStream",
                        { channel: channelId, ts },
                        ctx.signal,
                    );
                    return { ids: [ts] };
                },
            };
        },
        async file(file, place, ctx) {
            if (file.size !== undefined && file.size > ctx.max)
                throw new ChannelError("rejected", "The file is too large");
            let url = file.url;
            // Redirects are followed by hand, so the token is sent only to Slack's file host.
            for (let hop = 0; hop < 3; hop++) {
                if (!url || !isFileHost(url, options.url))
                    throw new ChannelError("rejected", "The file isn't on Slack's file host");
                const response = await request(url, {
                    headers: { authorization: "Bearer " + (await token(place.team)) },
                    redirect: "manual",
                    signal: ctx.signal,
                });
                if (response.status >= 300 && response.status < 400) {
                    await response.body?.cancel();
                    const next = response.headers.get("location");
                    url = next ? new URL(next, url).href : undefined;
                    continue;
                }
                if (!response.ok) {
                    await response.body?.cancel();
                    throw new ChannelError("rejected", `Slack file answered ${response.status}`);
                }
                return readCapped(response, ctx.max);
            }
            throw new ChannelError("rejected", "The file redirected too many times");
        },
        actions(native) {
            const found: Action[] = [];
            const visit = (v: unknown) => {
                if (Array.isArray(v)) v.forEach(visit);
                else if (isFields(v)) {
                    if (typeof v.action_id === "string") {
                        const act = decode(v.action_id, typeof v.value === "string" ? v.value : "");
                        found.push(act ?? { widget: "", action: v.action_id });
                    }
                    Object.values(v).forEach(visit);
                }
            };
            visit(native);
            return found;
        },
        layout: (card) => layout(card),
        renderers: {
            // The text form is what Slack stores and shows in notifications, so it never holds
            // the answer line or a signed link, which would let anyone in the channel use it.
            approval(data) {
                const wait = field(data, "wait");
                const input = field(data, "input");
                const approvers = field(data, "approvers");
                return {
                    native: [
                        section(escapeSlack(field(data, "summary"))),
                        ...(input ? [section("```" + escapeSlack(input) + "```")] : []),
                        context(
                            `${escapeSlack(field(data, "agent"))} needs a yes before doing this` +
                                (approvers ? `, from ${escapeSlack(approvers)}` : "") +
                                `. Expires ${expiry(field(data, "expires"))}.`,
                        ),
                        {
                            type: "actions",
                            elements: [
                                button("Approve", { wait, verb: "approve" }, 0, "primary"),
                                button("Decline", { wait, verb: "decline" }, 1),
                                button("Ask for changes", { wait, verb: "changes" }, 2),
                            ],
                        },
                    ],
                    text: escapeSlack(field(data, "summary")),
                };
            },
            settled(data) {
                const summary = field(data, "summary");
                return {
                    native: [
                        ...(summary ? [section(escapeSlack(summary))] : []),
                        context(escapeSlack(field(data, "outcome"))),
                    ],
                };
            },
        },
    });
    // The thread a message is in: Slack's reaction event names the message, not its thread.
    async function root(team: string, channelId: string, ts: string) {
        try {
            const data = await call(team, "conversations.replies", {
                channel: channelId,
                ts,
                limit: "1",
            });
            // Slack lists the thread's parent first.
            const messages: unknown = data.messages;
            const first: unknown = Array.isArray(messages) ? messages[0] : undefined;
            return (isFields(first) && (str(first.thread_ts) ?? str(first.ts))) || ts;
        } catch {
            return ts;
        }
    }
    async function actions(raw: Fields): Promise<Incoming<SlackPlace>[]> {
        const first: unknown = Array.isArray(raw.actions) ? raw.actions[0] : undefined;
        if (!isFields(first)) return [];
        const act = decode(need(first.action_id), str(first.value) ?? "");
        if (!act) return [];
        const team = need(isFields(raw.team) ? raw.team.id : undefined);
        const channelId = need(isFields(raw.channel) ? raw.channel.id : undefined);
        const message = isFields(raw.message) ? raw.message : {};
        const direct = channelId.startsWith("D");
        // A card in a DM thread maps to that thread, as the message that started it did.
        const ts = direct ? str(message.thread_ts) : (str(message.thread_ts) ?? str(message.ts));
        const place: SlackPlace = { team, conversation: channelId, ...(ts ? { thread: ts } : {}) };
        const sender = need(isFields(raw.user) ? raw.user.id : undefined);
        const id = need(raw.trigger_id);
        if ("widget" in act) {
            const label =
                isFields(first.text) && typeof first.text.text === "string"
                    ? first.text.text
                    : act.action;
            return [
                {
                    type: "press",
                    id,
                    team,
                    sender,
                    place,
                    widget: act.widget,
                    action: act.action,
                    label,
                    ...(act.value === undefined ? {} : { value: act.value }),
                },
            ];
        }
        const changes = act.verb === "changes";
        return [
            {
                type: "answer",
                id,
                team,
                sender,
                place,
                wait: act.wait,
                verb: act.verb,
                ...(act.value === undefined ? {} : { value: act.value }),
                // The modal asks what should change; its submission declines with that note.
                ...(changes ? { prompt: () => ask(team, id, act.wait, place) } : {}),
            },
        ];
    }
    async function ask(team: string, trigger: string, wait: string, place: SlackPlace) {
        await call(team, "views.open", {
            trigger_id: trigger,
            view: {
                type: "modal",
                callback_id: CHANGES,
                private_metadata: JSON.stringify({ wait, ...place }),
                title: { type: "plain_text", text: "Ask for changes" },
                submit: { type: "plain_text", text: "Send" },
                close: { type: "plain_text", text: "Cancel" },
                blocks: [
                    {
                        type: "input",
                        block_id: NOTE,
                        label: { type: "plain_text", text: "What should change?" },
                        element: {
                            type: "plain_text_input",
                            action_id: NOTE,
                            multiline: true,
                            max_length: 2000,
                        },
                    },
                ],
            },
        });
    }
    function submission(raw: Fields): Incoming<SlackPlace>[] {
        const view = isFields(raw.view) ? raw.view : {};
        if (view.callback_id !== CHANGES) return [];
        const meta: unknown = JSON.parse(need(view.private_metadata));
        if (!isFields(meta)) return [];
        const state = isFields(view.state) && isFields(view.state.values) ? view.state.values : {};
        const block = isFields(state[NOTE]) ? state[NOTE] : {};
        const note = isFields(block[NOTE]) ? (str(block[NOTE].value) ?? "") : "";
        const team = need(meta.team);
        return [
            {
                type: "answer",
                id: "view:" + need(view.id),
                team,
                sender: need(isFields(raw.user) ? raw.user.id : undefined),
                place: {
                    team,
                    conversation: need(meta.conversation ?? meta.channel),
                    ...(str(meta.thread) ? { thread: need(meta.thread) } : {}),
                },
                wait: need(meta.wait),
                verb: "decline",
                reason: note.trim() || "Changes were asked for",
            },
        ];
    }
}
function section(text: string): Json {
    return { type: "section", text: { type: "mrkdwn", text: text.slice(0, 3000) || " " } };
}
function context(text: string): Json {
    return { type: "context", elements: [{ type: "mrkdwn", text: text.slice(0, 3000) || " " }] };
}
// Slack's file host, or the origin of your own `url` for the Web API, which already gets the token.
function isFileHost(url: string, api: string | undefined) {
    try {
        const parsed = new URL(url);
        if (api !== undefined && parsed.origin === new URL(api).origin) return true;
        return parsed.protocol === "https:" && parsed.hostname === FILE_HOST && !parsed.port;
    } catch {
        return false;
    }
}
