import { createHmac, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

const LINQ_WEBHOOK_VERSION = "2026-02-03";
const optOut = new Set(["STOP", "UNSUBSCRIBE", "OPTOUT", "CANCEL", "END", "QUIT"]);
function linqOptsOut(text: string) {
    return optOut.has(text.trim()) || /^opt[\s-]*out$/i.test(text.trim());
}

function signWebhook(secret: string, id: string, body: string) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
    const signature = createHmac("sha256", key)
        .update(`${id}.${timestamp}.${body}`)
        .digest("base64");
    return {
        "webhook-id": id,
        "webhook-timestamp": timestamp,
        "webhook-signature": "v1," + signature,
    };
}

const FAKE_LINQ_WEBHOOK_SECRET = `whsec_${Buffer.from("test-linq-secret").toString("base64")}`;
const FAKE_LINQ_API_KEY = "fake-linq-key";

const FAKE_LINQ_LINE = "+15550109999";

interface FakeLinqOptions {
    apiKey?: string;
    webhookSecret?: string;
    webhookUrl?: string;
    line?: string;
}

interface FakeSend {
    id: string;
    chatId: string;
    to: string;
    from: string | null;
    text: string;
    media: string[];
    idempotencyKey: string | null;
    overrideOptOut: boolean;
    at: Date;
}

interface FakeFailure {
    status: number;
    code?: number;
    message?: string;
}

type LostResponse = { status: number } | "hang";

interface FakeAttachment {
    url?: string;
    content?: string | Buffer;
    filename?: string;
    mimeType?: string;
    sizeBytes?: number;
}

interface InboundOptions {
    eventId?: string;
    messageId?: string;
    service?: "iMessage" | "SMS" | "RCS";
    sentAt?: Date;
    attachments?: FakeAttachment[];
    links?: string[];
    isGroup?: boolean;
    healthStatus?: "HEALTHY" | "OPTED_OUT";
}

interface DeliveredWebhook {
    status: number;
    eventId: string;
    body: unknown;
}

interface HostedFile {
    deleted: boolean;
    content: Buffer;
    mimeType: string | null;
    filename: string | null;
    token: string;
}

interface Chat {
    id: string;
    handle: string;
    service: "iMessage" | "SMS" | "RCS";
}

function handleObject(handle: string, isMe: boolean, service: string) {
    return {
        handle,
        id: randomUUID(),
        is_me: isMe,
        joined_at: "2026-12-01T00:00:00.000Z",
        left_at: null,
        service,
        status: "active",
    };
}

async function readBody(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
        chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
}

function json(response: ServerResponse, status: number, body?: unknown): void {
    if (body === undefined) {
        response.writeHead(status).end();
        return;
    }
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

function linqError(status: number, code: number, message: string) {
    return { error: { status, code, message }, success: false };
}

export class FakeLinqServer {
    readonly sends: FakeSend[] = [];
    readonly typing: { chatId: string; action: "start" | "stop"; at: Date }[] = [];
    readonly reactions: { messageId: string; type: string }[] = [];

    readonly replays: string[] = [];

    readonly calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
    readonly line: string;
    readonly apiKey: string;
    readonly webhookSecret: string;
    webhookUrl: string | undefined;

    private readonly server: Server;
    private readonly chats = new Map<string, Chat>();
    private readonly byIdempotencyKey = new Map<string, { chat_id: string; message: unknown }>();
    private readonly optedOut = new Set<string>();
    private readonly files = new Map<string, HostedFile>();
    private readonly failures: FakeFailure[] = [];
    private readonly lostResponses: LostResponse[] = [];
    private port = 0;

    private constructor(options: FakeLinqOptions) {
        this.apiKey = options.apiKey ?? FAKE_LINQ_API_KEY;
        this.webhookSecret = options.webhookSecret ?? FAKE_LINQ_WEBHOOK_SECRET;
        this.webhookUrl = options.webhookUrl;
        this.line = options.line ?? FAKE_LINQ_LINE;
        this.server = createServer((request, response) => {
            this.route(request, response).catch((error: unknown) => {
                json(response, 500, linqError(500, 5000, (error as Error).message));
            });
        });
    }

    static async start(options: FakeLinqOptions = {}): Promise<FakeLinqServer> {
        const fake = new FakeLinqServer(options);
        await new Promise<void>((resolve, reject) => {
            fake.server.once("error", reject);
            fake.server.listen(0, "127.0.0.1", () => resolve());
        });
        fake.port = (fake.server.address() as AddressInfo).port;
        return fake;
    }

    get baseUrl(): string {
        return `http://127.0.0.1:${this.port}/api/partner/v3`;
    }

    attachmentUrl(id: string): string {
        const file = this.files.get(id);
        if (!file) {
            throw new Error(`The fake hosts no attachment ${id}`);
        }
        return `http://127.0.0.1:${this.port}/cdn/${id}?token=${file.token}`;
    }

    expireAttachmentLinks(): void {
        for (const file of this.files.values()) {
            file.token = randomUUID();
        }
    }

    readonly deletedAttachments: string[] = [];

    close(): Promise<void> {
        return new Promise((resolve) => {
            this.server.closeAllConnections();
            this.server.close(() => resolve());
        });
    }

    reset(): void {
        this.sends.length = 0;
        this.typing.length = 0;
        this.reactions.length = 0;
        this.replays.length = 0;
        this.calls.length = 0;
        this.chats.clear();
        this.byIdempotencyKey.clear();
        this.optedOut.clear();
        this.files.clear();
        this.deletedAttachments.length = 0;
        this.failures.length = 0;
        this.lostResponses.length = 0;
    }

    get failuresLeft(): number {
        return this.failures.length;
    }

    failNextSends(...failures: FakeFailure[]): void {
        this.failures.push(...failures);
    }

    loseNextResponses(...losses: LostResponse[]): void {
        this.lostResponses.push(...losses);
    }

    sendsTo(handle: string): FakeSend[] {
        return this.sends.filter((send) => send.to === handle);
    }

    chatFor(handle: string, service: Chat["service"] = "iMessage"): Chat {
        for (const chat of this.chats.values()) {
            if (chat.handle === handle) {
                return chat;
            }
        }
        const chat = { id: randomUUID(), handle, service };
        this.chats.set(chat.id, chat);
        return chat;
    }

    inboundEvent(from: string, text: string, options: InboundOptions = {}) {
        const chat = this.chatFor(from, options.service);
        const service = options.service ?? chat.service;
        const sentAt = (options.sentAt ?? new Date()).toISOString();
        return {
            api_version: "v3",
            webhook_version: LINQ_WEBHOOK_VERSION,
            event_type: "message.received",
            event_id: options.eventId ?? randomUUID(),
            created_at: sentAt,
            trace_id: randomUUID().replace(/-/g, ""),
            partner_id: "fake-partner",
            data: {
                chat: {
                    id: chat.id,
                    is_group: options.isGroup ?? false,
                    owner_handle: handleObject(this.line, true, service),
                    health_status: {
                        status:
                            options.healthStatus ??
                            (this.optedOut.has(chat.handle) ? "OPTED_OUT" : "HEALTHY"),
                    },
                },
                id: options.messageId ?? randomUUID(),
                direction: "inbound",
                sender_handle: handleObject(from, false, service),
                parts: [
                    ...(text ? [{ type: "text", value: text }] : []),
                    ...(options.links ?? []).map((url) => ({ type: "link", value: url })),
                    ...(options.attachments ?? []).map((attachment) => {
                        const id = randomUUID();
                        return {
                            type: "media",
                            id,
                            url: attachment.url ?? this.host(id, attachment),
                            filename: attachment.filename ?? null,
                            mime_type: attachment.mimeType ?? null,
                            size_bytes: attachment.sizeBytes ?? null,
                        };
                    }),
                ],
                effect: null,
                reply_to: null,
                sent_at: sentAt,
                delivered_at: null,
                read_at: null,
                service,
            },
        };
    }

    deliveryEvent(
        messageId: string,
        status: "sent" | "delivered" | "read" | "failed",
        { at = new Date(), reason = "Message send timed out", eventId = randomUUID() } = {},
    ) {
        const send = this.sends.find((candidate) => candidate.id === messageId);
        if (!send) {
            throw new Error(`The fake never sent ${messageId}`);
        }
        const chat = this.chats.get(send.chatId)!;
        const envelope = {
            api_version: "v3",
            webhook_version: LINQ_WEBHOOK_VERSION,
            event_type: `message.${status}`,
            event_id: eventId,
            created_at: at.toISOString(),
            trace_id: randomUUID().replace(/-/g, ""),
            partner_id: "fake-partner",
        };
        if (status === "failed") {
            return {
                ...envelope,
                data: {
                    chat_id: chat.id,
                    message_id: messageId,
                    code: 4006,
                    detail_code: null,
                    reason,
                    service: null,
                    failed_at: at.toISOString(),
                },
            };
        }
        return {
            ...envelope,
            data: {
                chat: {
                    id: chat.id,
                    is_group: false,
                    owner_handle: handleObject(this.line, true, chat.service),
                },
                id: messageId,
                idempotency_key: send.idempotencyKey,
                direction: "outbound",
                sender_handle: handleObject(this.line, true, chat.service),
                parts: [{ type: "text", value: send.text }],
                sent_at: send.at.toISOString(),
                delivered_at: status === "delivered" || status === "read" ? at.toISOString() : null,
                read_at: status === "read" ? at.toISOString() : null,
                service: chat.service,
            },
        };
    }

    async post(
        event: { event_id: string },
        { secret = this.webhookSecret, headers = {} } = {},
    ): Promise<DeliveredWebhook> {
        if (!this.webhookUrl) {
            throw new Error("Set webhookUrl before posting webhooks");
        }
        const body = JSON.stringify(event);
        const response = await fetch(this.webhookUrl, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                ...signWebhook(secret, `msg_${randomUUID()}`, body),
                ...headers,
            },
            body,
        });
        const text = await response.text();
        return {
            status: response.status,
            eventId: event.event_id,
            body: text ? (JSON.parse(text) as unknown) : null,
        };
    }

    async inbound(
        from: string,
        text: string,
        options: InboundOptions = {},
    ): Promise<DeliveredWebhook & { messageId: string }> {
        if (linqOptsOut(text)) {
            this.optedOut.add(from);
        } else {
            this.optedOut.delete(from);
        }
        const event = this.inboundEvent(from, text, options);
        return { ...(await this.post(event)), messageId: event.data.id };
    }

    deliver(messageId: string, at?: Date): Promise<DeliveredWebhook> {
        return this.post(this.deliveryEvent(messageId, "delivered", at ? { at } : {}));
    }

    read(messageId: string, at?: Date): Promise<DeliveredWebhook> {
        return this.post(this.deliveryEvent(messageId, "read", at ? { at } : {}));
    }

    fail(messageId: string, reason?: string): Promise<DeliveredWebhook> {
        return this.post(this.deliveryEvent(messageId, "failed", reason ? { reason } : {}));
    }

    private host(id: string, attachment: FakeAttachment): string {
        const content = attachment.content ?? `file ${id}`;
        this.files.set(id, {
            deleted: false,
            content: typeof content === "string" ? Buffer.from(content) : content,
            mimeType: attachment.mimeType ?? null,
            filename: attachment.filename ?? null,
            token: randomUUID(),
        });
        return this.attachmentUrl(id);
    }

    private serveFile(url: URL, response: ServerResponse): void {
        const id = decodeURIComponent(url.pathname.slice("/cdn/".length));
        const file = this.files.get(id);
        if (!file || file.deleted) {
            response.writeHead(404).end();
            return;
        }
        if (url.searchParams.get("token") !== file.token) {
            response.writeHead(403).end("Link expired");
            return;
        }
        response
            .writeHead(200, {
                "content-type": file.mimeType ?? "application/octet-stream",
                "content-length": String(file.content.length),
            })
            .end(file.content);
    }

    private async route(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const url = new URL(request.url ?? "/", "http://fake");
        if (request.method === "GET" && url.pathname.startsWith("/cdn/")) {
            this.serveFile(url, response);
            return;
        }
        const path = url.pathname.replace(/^\/api\/partner\/v3/, "");
        if (request.headers.authorization !== `Bearer ${this.apiKey}`) {
            json(response, 401, linqError(401, 1001, "Invalid API key"));
            return;
        }
        const raw = await readBody(request);
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        this.calls.push({ method: request.method ?? "GET", path, body });
        let match: RegExpExecArray | null;
        if (request.method === "POST" && path === "/messages") {
            const to = (body.to as string[] | undefined)?.[0];
            if (!to) {
                json(response, 400, linqError(400, 1002, "to is required"));
                return;
            }
            await this.send(this.chatFor(to), body, request, response);
            return;
        }
        if ((match = /^\/chats\/([^/]+)\/messages$/.exec(path)) && request.method === "POST") {
            const chat = this.chats.get(decodeURIComponent(match[1]!));
            if (!chat) {
                json(response, 404, linqError(404, 3001, "Chat not found"));
                return;
            }
            await this.send(chat, body, request, response);
            return;
        }
        if ((match = /^\/chats\/([^/]+)\/typing$/.exec(path))) {
            const chatId = decodeURIComponent(match[1]!);
            if (!this.chats.has(chatId)) {
                json(response, 404, linqError(404, 3001, "Chat not found"));
                return;
            }
            const action = request.method === "DELETE" ? "stop" : "start";
            this.typing.push({ chatId, action, at: new Date() });
            json(response, 204);
            return;
        }
        if ((match = /^\/attachments\/([^/]+)$/.exec(path)) && request.method === "DELETE") {
            const id = decodeURIComponent(match[1]!);
            const file = this.files.get(id);
            if (!file || file.deleted) {
                json(response, 404, linqError(404, 3002, "Attachment not found"));
                return;
            }
            file.deleted = true;
            this.deletedAttachments.push(id);
            json(response, 204);
            return;
        }
        if ((match = /^\/attachments\/([^/]+)$/.exec(path)) && request.method === "GET") {
            const id = decodeURIComponent(match[1]!);
            const file = this.files.get(id);
            if (!file || file.deleted) {
                json(response, 404, linqError(404, 3002, "Attachment not found"));
                return;
            }

            json(response, 200, {
                id,
                download_url: this.attachmentUrl(id),
                url: this.attachmentUrl(id),
                filename: file.filename,
                content_type: file.mimeType,
                mime_type: file.mimeType,
                size_bytes: file.content.length,
            });
            return;
        }
        if ((match = /^\/messages\/([^/]+)\/reactions$/.exec(path)) && request.method === "POST") {
            this.reactions.push({
                messageId: decodeURIComponent(match[1]!),
                type: String(body.type),
            });
            json(response, 200, { status: "accepted", trace_id: randomUUID() });
            return;
        }
        json(response, 404, linqError(404, 1004, "Not found"));
    }

    private async send(
        chat: Chat,
        body: Record<string, unknown>,
        request: IncomingMessage,
        response: ServerResponse,
    ): Promise<void> {
        const message = (body.message ?? {}) as {
            parts?: { type: string; value?: string; url?: string }[];
            idempotency_key?: string;
        };
        const parts = message.parts ?? [];
        if (parts.length === 0) {
            json(response, 400, linqError(400, 1002, "message.parts is required"));
            return;
        }
        const bad = parts.find((part) =>
            part.type === "text"
                ? typeof part.value !== "string" || part.value.length > 10_000
                : part.type === "media"
                  ? !/^https?:\/\//.test(part.url ?? "")
                  : part.type !== "link",
        );
        if (bad) {
            json(response, 400, linqError(400, 1002, `Invalid ${bad.type} part`));
            return;
        }
        const key =
            message.idempotency_key ??
            (request.headers["idempotency-key"] as string | undefined) ??
            null;
        const replay = key ? this.byIdempotencyKey.get(key) : undefined;
        if (key && replay) {
            this.replays.push(key);
            json(response, 202, replay);
            return;
        }
        const failure = this.failures.shift();
        if (failure) {
            json(
                response,
                failure.status,
                linqError(failure.status, failure.code ?? 5000, failure.message ?? "Failure"),
            );
            return;
        }

        const overrideOptOut = body.override_optout === true;
        if (this.optedOut.has(chat.handle) && !overrideOptOut) {
            json(response, 403, linqError(403, 2024, "Recipient has opted out"));
            return;
        }
        const text = (message.parts ?? [])
            .filter((part) => part.type === "text")
            .map((part) => part.value ?? "")
            .join("\n");
        const send: FakeSend = {
            id: randomUUID(),
            chatId: chat.id,
            to: chat.handle,
            from: typeof body.from === "string" ? body.from : null,
            text,
            media: parts.flatMap((part) => (part.type === "media" && part.url ? [part.url] : [])),
            idempotencyKey: key,
            overrideOptOut,
            at: new Date(),
        };
        this.sends.push(send);
        const result = {
            chat_id: chat.id,
            message: { id: send.id, delivery_status: "pending", service: chat.service },
        };
        if (key) {
            this.byIdempotencyKey.set(key, result);
        }
        const lost = this.lostResponses.shift();
        if (lost === undefined) {
            json(response, 202, result);
        } else if (lost !== "hang") {
            json(response, lost.status, linqError(lost.status, 5000, "Failure after accept"));
        }
    }
}
