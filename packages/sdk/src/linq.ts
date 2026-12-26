import { createHmac, timingSafeEqual } from "node:crypto";
import {
    channel,
    ChannelError,
    readCapped,
    type BatchWindow,
    type Channel,
    type FileRef,
    type Incoming,
} from "./channel.ts";
import { bubbles } from "./format.ts";

export type LinqPlace = { chat: string };
export type LinqOptions = {
    // The partner API key.
    token: string;
    // The webhook signing secret, as Linq shows it ("whsec_..." or base64).
    secret: string;
    // Texts from one person within this window start one run. Off by default.
    batch?: BatchWindow;
    // How replies are split into bubbles: at most `max` characters each, default 320. Past
    // `count` bubbles, default 4, short ones are packed together; a long reply can still take
    // more. On SMS each bubble is billed in segments of 160 characters, or 70 with an emoji.
    bubbles?: { max?: number; count?: number };
    // The API's address. Default https://api.linqapp.com/api/partner/v3.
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
// Linq refuses a send to someone who texted STOP with this code.
const OPTED_OUT = 2024;
// Statuses a CDN gives for a link that has expired.
const EXPIRED = [401, 403, 404, 410];

// The Standard Webhooks signature Linq sends, within five minutes.
export function verifyLinq(request: Request, secret: string, body: string) {
    const timestamp = request.headers.get("webhook-timestamp");
    const id = request.headers.get("webhook-id");
    if (!secret || !id || !timestamp || !/^\d+$/.test(timestamp)) return false;
    if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
    const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
    if (!key.length) return false;
    const expected = Buffer.from(
        "v1," +
            createHmac("sha256", key)
                .update(id + "." + timestamp + "." + body)
                .digest("base64"),
    );
    return (request.headers.get("webhook-signature") ?? "").split(" ").some((s) => {
        const given = Buffer.from(s);
        return given.length === expected.length && timingSafeEqual(given, expected);
    });
}

/** The Linq channel for iMessage, RCS and SMS: bubbles, typing, files and STOP. */
export function linq(options: LinqOptions): Channel<LinqPlace> {
    const base = (options.url ?? "https://api.linqapp.com/api/partner/v3").replace(/\/+$/, "");
    const request = options.fetch ?? fetch;
    async function call(
        method: string,
        path: string,
        body?: unknown,
        headers: Record<string, string> = {},
        signal?: AbortSignal,
    ): Promise<Fields> {
        let response: Response;
        const timeout = AbortSignal.timeout(10_000);
        try {
            response = await request(base + path, {
                method,
                headers: {
                    authorization: "Bearer " + options.token,
                    accept: "application/json",
                    ...(body === undefined ? {} : { "content-type": "application/json" }),
                    ...headers,
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
                signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            });
        } catch (error) {
            throw new ChannelError("unavailable", "Linq request failed", { cause: error });
        }
        const text = await response.text();
        let data: unknown;
        try {
            data = text ? JSON.parse(text) : {};
        } catch {
            data = {};
        }
        if (response.ok) return isFields(data) ? data : {};
        const code = isFields(data) && isFields(data.error) ? data.error.code : undefined;
        if (code === OPTED_OUT)
            throw new ChannelError("opted_out", "The person has opted out of messages");
        if (response.status === 429) {
            const wait = Number(response.headers.get("retry-after"));
            throw new ChannelError("rate_limited", "Linq rate limited the request", {
                ...(wait > 0 ? { retryAfter: wait } : {}),
            });
        }
        if (response.status >= 500 || response.status === 408)
            throw new ChannelError("unavailable", `Linq answered ${response.status}`);
        throw new ChannelError("rejected", `Linq refused the request with ${response.status}`);
    }
    async function download(url: string, max: number, signal: AbortSignal) {
        if (!/^https?:\/\//i.test(url)) throw new ChannelError("rejected", "Not a web address");
        const response = await request(url, { signal });
        if (!response.ok) {
            await response.body?.cancel();
            if (EXPIRED.includes(response.status)) return undefined;
            throw new ChannelError("unavailable", `The file answered ${response.status}`);
        }
        return readCapped(response, max);
    }
    return channel<LinqPlace>({
        name: "linq",
        capabilities: {
            format: "plain",
            maxChars: 10_000,
            maxButtons: 0,
            layouts: false,
            edit: false,
            stream: false,
            receivesFiles: true,
            typing: true,
            optOut: true,
        },
        ...(options.batch ? { batch: options.batch } : {}),
        verify: (req, body) => verifyLinq(req, options.secret, body),
        async parse(_request, body) {
            const raw: unknown = JSON.parse(body);
            if (!isFields(raw) || !isFields(raw.data)) return [];
            const data = raw.data;
            const type = raw.event_type;
            if (
                type === "message.delivered" ||
                type === "message.read" ||
                type === "message.failed"
            ) {
                const key = str(data.idempotency_key)?.replace(/:\d+$/, "");
                const reason = str(data.reason);
                return [
                    {
                        type: "receipt",
                        id: need(raw.event_id),
                        message: need(data.id ?? data.message_id),
                        status:
                            type === "message.read"
                                ? "read"
                                : type === "message.failed"
                                  ? "failed"
                                  : "delivered",
                        ...(key ? { key } : {}),
                        ...(reason ? { reason } : {}),
                    },
                ];
            }
            if (type !== "message.received") return [];
            const chat = isFields(data.chat) ? data.chat : {};
            const parts = (Array.isArray(data.parts) ? data.parts : []).filter(isFields);
            const text = parts
                .filter((p) => p.type !== "media" && typeof p.value === "string" && p.value)
                .map((p) => String(p.value))
                .join("\n");
            const files: FileRef[] = parts
                .filter((p) => p.type === "media" && str(p.url))
                .map((p) => ({
                    name: str(p.filename) ?? "attachment",
                    mime: str(p.mime_type) ?? "application/octet-stream",
                    url: need(p.url),
                    ...(str(p.id) ? { id: need(p.id) } : {}),
                    ...(typeof p.size_bytes === "number" ? { size: p.size_bytes } : {}),
                }));
            const group = chat.is_group === true;
            const chatId = need(chat.id);
            const owner = isFields(chat.owner_handle) ? str(chat.owner_handle.handle) : undefined;
            const message: Incoming<LinqPlace> = {
                type: "message",
                id: need(raw.event_id),
                team: owner ?? chatId,
                sender: need(isFields(data.sender_handle) ? data.sender_handle.handle : undefined),
                place: { chat: chatId },
                audience: group ? "shared" : "private",
                addressed: !group,
                text,
                ...(files.length ? { files } : {}),
            };
            return [message];
        },
        thread: (place) => place.chat,
        async send(message, place, ctx) {
            // Nothing but the replies to STOP, START and HELP reaches a person who sent STOP.
            if (ctx.optedOut && !message.keyword)
                throw new ChannelError("opted_out", "The person has opted out of messages");
            const texts = bubbles(message.text, options.bubbles);
            const media = message.parts.flatMap((p) =>
                p.type === "file" ? [{ type: "media", url: p.url }] : [],
            );
            const ids: string[] = [];
            const sends = texts.length ? texts : media.length ? [""] : [];
            for (const [i, text] of sends.entries()) {
                const key = message.key + ":" + i;
                const last = i === sends.length - 1;
                const sent = await call(
                    "POST",
                    "/chats/" + encodeURIComponent(place.chat) + "/messages",
                    {
                        message: {
                            parts: [
                                ...(text ? [{ type: "text", value: text }] : []),
                                ...(last ? media : []),
                            ],
                            idempotency_key: key,
                        },
                        // Carriers expect the answers to STOP and HELP even after an opt-out.
                        ...(message.keyword === "stop" || message.keyword === "help"
                            ? { override_optout: true }
                            : {}),
                    },
                    { "idempotency-key": key },
                    ctx.signal,
                );
                const id = isFields(sent.message) ? str(sent.message.id) : undefined;
                if (!id)
                    throw new ChannelError("unavailable", "Linq accepted a message with no id");
                ids.push(id);
            }
            return { ids };
        },
        async typing(place, on, ctx) {
            await call(
                on ? "POST" : "DELETE",
                "/chats/" + encodeURIComponent(place.chat) + "/typing",
                undefined,
                {},
                ctx.signal,
            );
        },
        async file(file, _place, ctx) {
            if (file.size !== undefined && file.size > ctx.max)
                throw new ChannelError("rejected", "The file is too large");
            const first = file.url ? await download(file.url, ctx.max, ctx.signal) : undefined;
            if (first) return first;
            // Links in webhooks expire; Linq hands out a fresh one while it has the file.
            if (!file.id) throw new ChannelError("rejected", "The file is no longer available");
            const fresh = await call(
                "GET",
                "/attachments/" + encodeURIComponent(file.id),
                undefined,
                {},
                ctx.signal,
            );
            const url = str(fresh.url) ?? str(fresh.download_url);
            const second = url ? await download(url, ctx.max, ctx.signal) : undefined;
            if (!second) throw new ChannelError("rejected", "The file is no longer available");
            return second;
        },
    });
}
