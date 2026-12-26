import { createHmac, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

const SLACK_BOT_EVENTS = ["app_mention", "message.channels", "message.groups", "message.im"];
const SLACK_BOT_SCOPES = [
    "chat:write",
    "chat:write.public",
    "chat:write.customize",
    "channels:history",
    "groups:history",
    "im:history",
    "files:read",
];

function signSlackRequest(secret: string, body: string, at: Date) {
    const timestamp = String(Math.floor(at.getTime() / 1000));
    const signature = createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex");
    return { "x-slack-request-timestamp": timestamp, "x-slack-signature": "v0=" + signature };
}

const FAKE_SLACK_SIGNING_SECRET = "fake-slack-signing-secret";
const FAKE_SLACK_APP_ID = "A0FAKEAPP01";

interface FakeSlackOptions {
    signingSecret?: string;
    eventsUrl?: string;
    interactivityUrl?: string;
    subscriptions?: readonly string[];
}

export interface FakeSlackTeam {
    id: string;
    name: string;
    domain: string;
}

export interface FakeSlackUser {
    id: string;
    teamId: string;
    name: string;
    realName: string;
    isBot: boolean;
}

export interface FakeSlackChannel {
    id: string;
    teamId: string;
    name: string | null;
    isPrivate: boolean;
    isIm: boolean;
    isArchived: boolean;
    members: Set<string>;
}

interface FakeSlackFile {
    id: string;
    name: string;
    mimetype: string;
    content: Buffer;
}

export interface FakeSlackMessage {
    channel: string;
    teamId: string;
    ts: string;
    user: string | null;
    botId: string | null;
    username: string | null;
    iconUrl: string | null;
    iconEmoji: string | null;
    text: string;
    blocks: Record<string, unknown>[];
    threadTs: string | null;
    metadata: { event_type: string; event_payload: Record<string, unknown> } | null;
    edited: boolean;
    reactions: { name: string; users: string[] }[];
    files: FakeSlackFile[];

    streaming?: boolean;

    chunks?: string[];
}

interface FakeSlackInstall {
    teamId: string;
    token: string;
    botUserId: string;
    botId: string;
    scopes: string[];
    installerUserId: string;
    revoked: boolean;
}

interface FakeSlackView {
    id: string;
    teamId: string;
    userId: string;
    view: Record<string, unknown>;
    open: boolean;
}

interface FakeSlackDelivery {
    eventId: string | null;
    type: string;
    status: number;
    body: string;
    attempt: number;
}

interface FakeSlackFailure {
    method: string;
    error: string | { rateLimitedFor: number } | { status: number };
}

type FakeSlackSigning = "valid" | "none" | "wrong_secret" | "stale";

interface Trigger {
    teamId: string;
    userId: string;
    at: number;
    used: boolean;
}

interface ApiError {
    error: string;
    extra?: Record<string, unknown>;
}

type Params = Record<string, string>;

const TRIGGER_TTL_MS = 3000;
const DELIVERY_TIMEOUT_MS = 3000;

const HISTORY_SCOPE = { channel: "channels:history", group: "groups:history", im: "im:history" };

function fail(error: string, extra?: Record<string, unknown>): never {
    throw Object.assign(new Error(error), { api: { error, ...(extra ? { extra } : {}) } });
}

async function readBody(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
        chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
}

function parseParams(raw: string, contentType: string): Params {
    if (contentType.includes("application/json")) {
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        return Object.fromEntries(
            Object.entries(parsed).map(([key, value]) => [
                key,
                typeof value === "string" ? value : JSON.stringify(value),
            ]),
        );
    }
    return Object.fromEntries(new URLSearchParams(raw));
}

function json(response: ServerResponse, status: number, body: unknown, headers = {}): void {
    response
        .writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers })
        .end(JSON.stringify(body));
}

function parseJson<T>(value: string | undefined, error: string): T | undefined {
    if (value === undefined || value === "") {
        return undefined;
    }
    try {
        return JSON.parse(value) as T;
    } catch {
        return fail(error);
    }
}

export class FakeSlackServer {
    readonly signingSecret: string;
    readonly appId = FAKE_SLACK_APP_ID;
    eventsUrl: string | undefined;
    interactivityUrl: string | undefined;

    echoBotMessages = true;
    readonly deliveries: FakeSlackDelivery[] = [];
    readonly views: FakeSlackView[] = [];

    readonly calls: { method: string; teamId: string | null; params: Record<string, string> }[] =
        [];

    private readonly server: Server;
    private readonly subscriptions: Set<string>;
    private readonly teams = new Map<string, FakeSlackTeam>();
    private readonly users = new Map<string, FakeSlackUser>();
    private readonly channels = new Map<string, FakeSlackChannel>();
    private readonly installs: FakeSlackInstall[] = [];
    private readonly log: FakeSlackMessage[] = [];
    private readonly triggers = new Map<string, Trigger>();
    private readonly sent = new Map<string, string>();
    private readonly failures: FakeSlackFailure[] = [];
    private readonly listeners = new Set<(post: FakeSlackMessage) => void>();
    private readonly inFlight = new Set<Promise<unknown>>();
    private counter = 0;
    private port = 0;

    private constructor(options: FakeSlackOptions) {
        this.signingSecret = options.signingSecret ?? FAKE_SLACK_SIGNING_SECRET;
        this.eventsUrl = options.eventsUrl;
        this.interactivityUrl = options.interactivityUrl;
        this.subscriptions = new Set(options.subscriptions ?? SLACK_BOT_EVENTS);
        this.server = createServer((request, response) => {
            this.route(request, response).catch((error: unknown) => {
                json(response, 500, { ok: false, error: "internal_error", detail: String(error) });
            });
        });
    }

    static async start(options: FakeSlackOptions = {}): Promise<FakeSlackServer> {
        const fake = new FakeSlackServer(options);
        await new Promise<void>((resolve, reject) => {
            fake.server.once("error", reject);
            fake.server.listen(0, "127.0.0.1", () => resolve());
        });
        fake.port = (fake.server.address() as AddressInfo).port;
        return fake;
    }

    get url(): string {
        return `http://127.0.0.1:${this.port}`;
    }

    get apiUrl(): string {
        return `${this.url}/api`;
    }

    close(): Promise<void> {
        return new Promise((resolve) => {
            this.server.closeAllConnections();
            this.server.close(() => resolve());
        });
    }

    reset(): void {
        for (const store of [this.teams, this.users, this.channels, this.triggers, this.sent]) {
            store.clear();
        }
        for (const list of [
            this.installs,
            this.log,
            this.deliveries,
            this.views,
            this.calls,
            this.failures,
        ]) {
            list.length = 0;
        }
        this.listeners.clear();
        this.echoBotMessages = true;
    }

    async idle(): Promise<void> {
        while (this.inFlight.size > 0) {
            await Promise.allSettled([...this.inFlight]);
        }
    }

    addTeam(name: string): FakeSlackTeam {
        const team = {
            id: this.id("T"),
            name,
            domain: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        };
        this.teams.set(team.id, team);
        return team;
    }

    addUser(
        teamId: string,
        name: string,
        options: {
            isBot?: boolean;
        } = {},
    ): FakeSlackUser {
        this.team(teamId);
        const handle = name.toLowerCase().replace(/[^a-z0-9]+/g, ".");
        const id = this.id("U");
        const user: FakeSlackUser = {
            id,
            teamId,
            name: handle,
            realName: name,
            isBot: options.isBot ?? false,
        };
        this.users.set(id, user);
        return user;
    }

    addChannel(
        teamId: string,
        name: string,
        options: { isPrivate?: boolean; members?: string[] } = {},
    ): FakeSlackChannel {
        this.team(teamId);
        const channel: FakeSlackChannel = {
            id: this.id("C"),
            teamId,
            name,
            isPrivate: options.isPrivate ?? false,
            isIm: false,
            isArchived: false,
            members: new Set(options.members ?? []),
        };
        this.channels.set(channel.id, channel);
        return channel;
    }

    invite(channelId: string, userId: string): void {
        this.channel(channelId).members.add(userId);
    }

    install(
        teamId: string,
        options: { scopes?: readonly string[]; installerUserId?: string } = {},
    ): FakeSlackInstall {
        const installer =
            options.installerUserId ??
            [...this.users.values()].find((user) => user.teamId === teamId && !user.isBot)?.id;
        if (!installer) {
            throw new Error("Add a person to the workspace before installing the app");
        }
        return this.grant(teamId, installer, [...(options.scopes ?? SLACK_BOT_SCOPES)]);
    }

    installFor(teamId: string): FakeSlackInstall | null {
        return this.installs.find((item) => item.teamId === teamId && !item.revoked) ?? null;
    }

    imWith(userId: string): FakeSlackChannel {
        const user = this.user(userId);
        const install = this.installFor(user.teamId);
        if (!install) {
            throw new Error("The app isn't installed in that workspace");
        }
        return this.im(user.teamId, userId, install.botUserId);
    }

    async post(
        userId: string,
        channelId: string,
        text: string,
        options: {
            threadTs?: string;
            files?: { name: string; mimetype?: string; content: string | Buffer }[];
        } = {},
    ): Promise<{ ts: string; deliveries: FakeSlackDelivery[] }> {
        const user = this.user(userId);
        const channel = this.channel(channelId);
        if (!channel.members.has(userId)) {
            throw new Error(`${user.realName} isn't in that conversation`);
        }
        const files = (options.files ?? []).map((file) => ({
            id: this.id("F"),
            name: file.name,
            mimetype: file.mimetype ?? "application/octet-stream",
            content: Buffer.from(file.content),
        }));
        const message = this.store({
            channel: channelId,
            teamId: channel.teamId,
            user: userId,
            text,
            threadTs: options.threadTs ?? null,
            files,
        });
        const install = this.installFor(channel.teamId);
        const deliveries: FakeSlackDelivery[] = [];
        if (!install || !channel.members.has(install.botUserId)) {
            return { ts: message.ts, deliveries };
        }
        const kind = this.kindOf(channel);
        const event: Record<string, unknown> = {
            user: userId,
            type: "message",
            ts: message.ts,
            client_msg_id: randomUUID(),
            text,

            ...(user.teamId === channel.teamId
                ? { team: channel.teamId }
                : { team: user.teamId, user_team: user.teamId, source_team: user.teamId }),
            ...(message.threadTs ? { thread_ts: message.threadTs } : {}),
            ...(files.length > 0
                ? {
                      subtype: "file_share",
                      files: files.map((file) => this.fileObject(channel.teamId, file)),
                  }
                : {}),
            channel: channelId,
            event_ts: message.ts,
            channel_type: kind,
        };
        const subscription =
            kind === "channel"
                ? "message.channels"
                : kind === "group"
                  ? "message.groups"
                  : "message.im";
        if (this.subscriptions.has(subscription)) {
            deliveries.push(...(await this.deliverEvent(install, event)));
        }
        if (
            kind !== "im" &&
            text.includes(`<@${install.botUserId}>`) &&
            this.subscriptions.has("app_mention")
        ) {
            const mention = Object.fromEntries(
                Object.entries(event).filter(
                    ([key]) => key !== "channel_type" && key !== "client_msg_id",
                ),
            );
            deliveries.push(
                ...(await this.deliverEvent(install, { ...mention, type: "app_mention" })),
            );
        }
        return { ts: message.ts, deliveries };
    }

    dm(userId: string, text: string, options: { threadTs?: string } = {}) {
        return this.post(userId, this.imWith(userId).id, text, options);
    }

    mention(userId: string, channelId: string, text: string, options: { threadTs?: string } = {}) {
        const install = this.installFor(this.channel(channelId).teamId);
        if (!install) {
            throw new Error("The app isn't installed in that workspace");
        }
        return this.post(userId, channelId, `<@${install.botUserId}> ${text}`, options);
    }

    async react(
        userId: string,
        message: { channel: string; ts: string },
        name: string,
    ): Promise<FakeSlackDelivery[]> {
        this.user(userId);
        const target = this.message(message.channel, message.ts);
        const channel = this.channel(target.channel);
        const reaction = target.reactions.find((item) => item.name === name);
        if (reaction) {
            reaction.users.push(userId);
        } else {
            target.reactions.push({ name, users: [userId] });
        }
        const install = this.installFor(channel.teamId);
        if (
            !install ||
            !channel.members.has(install.botUserId) ||
            !this.subscriptions.has("reaction_added")
        ) {
            return [];
        }
        return this.deliverEvent(install, {
            type: "reaction_added",
            user: userId,
            reaction: name,
            item_user: target.user ?? install.botUserId,
            item: { type: "message", channel: target.channel, ts: target.ts },
            event_ts: this.ts(),
        });
    }

    async click(
        userId: string,
        message: { channel: string; ts: string },
        button: string,
        options: { signing?: FakeSlackSigning } = {},
    ): Promise<FakeSlackDelivery> {
        const user = this.user(userId);
        const target = this.message(message.channel, message.ts);
        const channel = this.channel(target.channel);
        const found = this.buttons(target).find(
            ({ element }) =>
                element.action_id === button ||
                (element.text as { text?: string } | undefined)?.text === button,
        );
        if (!found) {
            throw new Error(`That message has no "${button}" button`);
        }
        const triggerId = `${this.counter + 1}.${this.counter + 2}.${randomUUID().replace(/-/g, "")}`;
        this.triggers.set(triggerId, {
            teamId: user.teamId,
            userId,
            at: Date.now(),
            used: false,
        });
        const hook = randomUUID();
        const team = this.team(user.teamId);
        return this.deliverInteraction(
            {
                type: "block_actions",
                user: { id: userId, username: user.name, name: user.name, team_id: user.teamId },
                api_app_id: this.appId,
                token: "fake-verification-token",
                container: {
                    type: "message",
                    message_ts: target.ts,
                    channel_id: target.channel,
                    is_ephemeral: false,
                    ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
                },
                trigger_id: triggerId,
                team: { id: team.id, domain: team.domain },
                enterprise: null,
                is_enterprise_install: false,
                channel: { id: channel.id, name: channel.name ?? "directmessage" },
                message: this.messageObject(target, true),
                state: { values: {} },
                response_url: `${this.url}/hooks/${hook}`,
                actions: [
                    {
                        ...found.element,
                        block_id: found.blockId,
                        action_ts: this.ts(),
                    },
                ],
            },
            options.signing,
        );
    }

    async submitView(
        userId: string,
        viewId: string,
        values: Record<string, string>,
    ): Promise<FakeSlackDelivery & { errors: Record<string, string> | null }> {
        const user = this.user(userId);
        const open = this.views.find((item) => item.id === viewId && item.open);
        if (!open || open.userId !== userId) {
            throw new Error("That person has no such modal open");
        }
        const team = this.team(user.teamId);
        const blocks = (open.view.blocks ?? []) as {
            block_id?: string;
            element?: { action_id?: string; type?: string };
        }[];
        const state: Record<string, Record<string, { type: string; value: string | null }>> = {};
        for (const block of blocks) {
            if (block.block_id && block.element?.action_id) {
                state[block.block_id] = {
                    [block.element.action_id]: {
                        type: block.element.type ?? "plain_text_input",
                        value: values[block.block_id] ?? null,
                    },
                };
            }
        }
        const delivery = await this.deliverInteraction({
            type: "view_submission",
            team: { id: team.id, domain: team.domain },
            user: { id: userId, username: user.name, name: user.name, team_id: user.teamId },
            api_app_id: this.appId,
            token: "fake-verification-token",
            trigger_id: `${randomUUID()}`,
            view: {
                ...open.view,
                id: open.id,
                team_id: team.id,
                app_id: this.appId,
                state: { values: state },
                hash: randomUUID(),
                root_view_id: open.id,
            },
            response_urls: [],
            is_enterprise_install: false,
            enterprise: null,
        });
        let errors: Record<string, string> | null = null;
        if (delivery.body) {
            const answer = JSON.parse(delivery.body) as {
                response_action?: string;
                errors?: Record<string, string>;
            };
            errors = answer.response_action === "errors" ? (answer.errors ?? {}) : null;
        }
        if (delivery.status === 200 && !errors) {
            open.open = false;
        }
        return { ...delivery, errors };
    }

    redeliver(eventId: string, reason = "http_timeout"): Promise<FakeSlackDelivery> {
        const body = this.sent.get(eventId);
        if (!body) {
            throw new Error(`No event ${eventId} was sent`);
        }
        const attempt = this.deliveries.filter((item) => item.eventId === eventId).length;
        return this.send(this.required(this.eventsUrl, "eventsUrl"), body, "application/json", {
            eventId,
            type: "retry",
            attempt,
            headers: { "x-slack-retry-num": String(attempt), "x-slack-retry-reason": reason },
        });
    }

    deliverRaw(body: string, signing: FakeSlackSigning = "valid"): Promise<FakeSlackDelivery> {
        return this.send(this.required(this.eventsUrl, "eventsUrl"), body, "application/json", {
            eventId: null,
            type: "raw",
            signing,
        });
    }

    failNext(...failures: FakeSlackFailure[]): void {
        this.failures.push(...failures);
    }

    messages(channelId: string): FakeSlackMessage[] {
        return this.log.filter((message) => message.channel === channelId);
    }

    posts(channelId?: string): FakeSlackMessage[] {
        return this.log.filter(
            (message) => message.botId !== null && (!channelId || message.channel === channelId),
        );
    }

    onPost(listener: (post: FakeSlackMessage) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    waitForPost(
        matches: (post: FakeSlackMessage) => boolean = () => true,
        timeoutMs = 5000,
    ): Promise<FakeSlackMessage> {
        const already = this.posts().find(matches);
        if (already) {
            return Promise.resolve(already);
        }
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                stop();
                reject(new Error("The app posted nothing that matches"));
            }, timeoutMs);
            const stop = this.onPost((post) => {
                if (matches(post)) {
                    clearTimeout(timer);
                    stop();
                    resolve(post);
                }
            });
        });
    }

    fileUrl(teamId: string, file: Pick<FakeSlackFile, "id" | "name">): string {
        return `${this.url}/files-pri/${teamId}-${file.id}/download/${encodeURIComponent(file.name)}`;
    }

    private id(prefix: string): string {
        this.counter += 1;
        return `${prefix}0FAKE${String(this.counter).padStart(5, "0")}`;
    }

    private ts(): string {
        this.counter += 1;
        const seconds = Math.floor(Date.now() / 1000);
        return `${seconds}.${String(this.counter % 1_000_000).padStart(6, "0")}`;
    }

    private required(value: string | undefined, name: string): string {
        if (!value) {
            throw new Error(`Set ${name} before the fake sends the app anything`);
        }
        return value;
    }

    private team(id: string): FakeSlackTeam {
        return this.teams.get(id) ?? fail("team_not_found");
    }

    private user(id: string): FakeSlackUser {
        return this.users.get(id) ?? fail("user_not_found");
    }

    private channel(id: string): FakeSlackChannel {
        return this.channels.get(id) ?? fail("channel_not_found");
    }

    private message(channel: string, ts: string): FakeSlackMessage {
        return (
            this.log.find((item) => item.channel === channel && item.ts === ts) ??
            fail("message_not_found")
        );
    }

    private kindOf(channel: FakeSlackChannel): "im" | "group" | "channel" {
        return channel.isIm ? "im" : channel.isPrivate ? "group" : "channel";
    }

    private im(teamId: string, userId: string, botUserId: string): FakeSlackChannel {
        const existing = [...this.channels.values()].find(
            (channel) =>
                channel.isIm && channel.members.has(userId) && channel.members.has(botUserId),
        );
        if (existing) {
            return existing;
        }
        const channel: FakeSlackChannel = {
            id: this.id("D"),
            teamId,
            name: null,
            isPrivate: true,
            isIm: true,
            isArchived: false,
            members: new Set([userId, botUserId]),
        };
        this.channels.set(channel.id, channel);
        return channel;
    }

    private grant(teamId: string, installerUserId: string, scopes: string[]): FakeSlackInstall {
        const existing = this.installFor(teamId);
        if (existing) {
            existing.revoked = true;
        }
        const bot = existing?.botUserId ?? this.addUser(teamId, "Fake App", { isBot: true }).id;
        const install: FakeSlackInstall = {
            teamId,
            token: `xoxb-fake-${teamId}-${randomUUID()}`,
            botUserId: bot,
            botId: existing?.botId ?? this.id("B"),
            scopes: [...new Set([...(existing?.scopes ?? []), ...scopes])],
            installerUserId,
            revoked: false,
        };
        this.installs.push(install);
        return install;
    }

    private store(input: {
        channel: string;
        teamId: string;
        user: string | null;
        text: string;
        threadTs: string | null;
        botId?: string | null;
        username?: string | null;
        iconUrl?: string | null;
        iconEmoji?: string | null;
        blocks?: Record<string, unknown>[];
        metadata?: FakeSlackMessage["metadata"];
        files?: FakeSlackFile[];
    }): FakeSlackMessage {
        const message: FakeSlackMessage = {
            channel: input.channel,
            teamId: input.teamId,
            ts: this.ts(),
            user: input.user,
            botId: input.botId ?? null,
            username: input.username ?? null,
            iconUrl: input.iconUrl ?? null,
            iconEmoji: input.iconEmoji ?? null,
            text: input.text,
            blocks: input.blocks ?? [],
            threadTs: input.threadTs,
            metadata: input.metadata ?? null,
            edited: false,
            reactions: [],
            files: input.files ?? [],
        };
        this.log.push(message);
        return message;
    }

    private buttons(message: FakeSlackMessage) {
        return message.blocks.flatMap((block) =>
            block.type === "actions" && Array.isArray(block.elements)
                ? (block.elements as Record<string, unknown>[])
                      .filter((element) => element.type === "button")
                      .map((element) => ({
                          element,
                          blockId: typeof block.block_id === "string" ? block.block_id : "",
                      }))
                : [],
        );
    }

    private fileObject(teamId: string, file: FakeSlackFile): Record<string, unknown> {
        const url = this.fileUrl(teamId, file);
        return {
            id: file.id,
            name: file.name,
            title: file.name,
            mimetype: file.mimetype,
            size: file.content.byteLength,
            url_private: url.replace("/download/", "/"),
            url_private_download: url,
        };
    }

    private messageObject(message: FakeSlackMessage, withMetadata: boolean) {
        const install = this.installs.find((item) => item.botId === message.botId);
        const custom = message.username !== null || message.iconUrl !== null;
        return {
            type: "message",
            ...(message.botId && custom ? { subtype: "bot_message" } : {}),
            text: message.text,
            ts: message.ts,
            ...(message.user ? { user: message.user } : {}),
            ...(message.botId && !custom && install ? { user: install.botUserId } : {}),
            ...(message.botId ? { bot_id: message.botId, app_id: this.appId } : {}),
            ...(message.username ? { username: message.username } : {}),
            ...(message.iconUrl
                ? { icons: { image_48: message.iconUrl } }
                : message.iconEmoji
                  ? { icons: { emoji: message.iconEmoji } }
                  : {}),
            ...(message.threadTs ? { thread_ts: message.threadTs } : {}),
            ...(message.blocks.length > 0 ? { blocks: message.blocks } : {}),
            ...(message.metadata && withMetadata ? { metadata: message.metadata } : {}),
            ...(message.edited
                ? { edited: { user: install?.botUserId ?? "", ts: this.ts() } }
                : {}),
            ...(message.reactions.length > 0
                ? {
                      reactions: message.reactions.map((reaction) => ({
                          ...reaction,
                          count: reaction.users.length,
                      })),
                  }
                : {}),
            team: message.teamId,
        };
    }

    private async deliverEvent(
        install: FakeSlackInstall,
        event: Record<string, unknown>,
    ): Promise<FakeSlackDelivery[]> {
        if (!this.eventsUrl) {
            return [];
        }
        const eventId = this.id("Ev");
        const body = JSON.stringify({
            token: "fake-verification-token",
            team_id: install.teamId,
            api_app_id: this.appId,
            event,
            type: "event_callback",
            event_id: eventId,
            event_time: Math.floor(Date.now() / 1000),
            authorizations: [
                {
                    enterprise_id: null,
                    team_id: install.teamId,
                    user_id: install.botUserId,
                    is_bot: true,
                    is_enterprise_install: false,
                },
            ],
            is_ext_shared_channel: false,
            event_context: `4-${Buffer.from(eventId).toString("base64url")}`,
        });
        this.sent.set(eventId, body);
        return [
            await this.send(this.eventsUrl, body, "application/json", {
                eventId,
                type: String(event.type),
            }),
        ];
    }

    private deliverInteraction(
        payload: Record<string, unknown>,
        signing?: FakeSlackSigning,
    ): Promise<FakeSlackDelivery> {
        return this.send(
            this.required(this.interactivityUrl, "interactivityUrl"),
            new URLSearchParams({ payload: JSON.stringify(payload) }).toString(),
            "application/x-www-form-urlencoded",
            { eventId: null, type: String(payload.type), ...(signing ? { signing } : {}) },
        );
    }

    private send(
        url: string,
        body: string,
        contentType: string,
        meta: {
            eventId: string | null;
            type: string;
            attempt?: number;
            signing?: FakeSlackSigning;
            headers?: Record<string, string>;
        },
    ): Promise<FakeSlackDelivery> {
        const signing = meta.signing ?? "valid";

        const signedAt = signing === "stale" ? new Date(Date.now() - 6 * 60_000) : new Date();
        const secret = signing === "wrong_secret" ? "another-secret" : this.signingSecret;
        const work = (async (): Promise<FakeSlackDelivery> => {
            let status = 0;
            let answer: string;
            try {
                const response = await fetch(url, {
                    method: "POST",
                    headers: {
                        "content-type": contentType,
                        "user-agent": "Slackbot 1.0 (+https://api.slack.com/robots)",
                        ...(signing === "none" ? {} : signSlackRequest(secret, body, signedAt)),
                        ...meta.headers,
                    },
                    body,
                    signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
                });
                status = response.status;
                answer = await response.text();
            } catch (error) {
                answer = String(error);
            }
            const delivery: FakeSlackDelivery = {
                eventId: meta.eventId,
                type: meta.type,
                status,
                body: answer,
                attempt: meta.attempt ?? 0,
            };
            this.deliveries.push(delivery);
            return delivery;
        })();
        this.inFlight.add(work);
        return work.finally(() => this.inFlight.delete(work));
    }

    private async route(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const url = new URL(request.url ?? "/", this.url);
        const [, first, ...rest] = url.pathname.split("/");
        if (request.method === "GET" && first === "files-pri") {
            this.serveFile(request, rest[0] ?? "", response);
            return;
        }
        if (first === "api" && rest[0]) {
            const raw = request.method === "POST" ? await readBody(request) : "";
            const params = {
                ...Object.fromEntries(url.searchParams),
                ...parseParams(raw, request.headers["content-type"] ?? ""),
            };
            this.api(rest[0], params, request, response);
            return;
        }
        response.writeHead(404).end();
    }

    private serveFile(request: IncomingMessage, key: string, response: ServerResponse): void {
        const [teamId, fileId] = key.split("-");
        const token = (request.headers.authorization ?? "").replace(/^Bearer /, "");
        const install = this.installs.find((item) => item.token === token && !item.revoked);
        const file = this.log
            .flatMap((message) => message.files)
            .find((item) => item.id === fileId);
        if (!file) {
            response.writeHead(404).end();
            return;
        }
        if (!install || install.teamId !== teamId || !install.scopes.includes("files:read")) {
            response
                .writeHead(200, { "content-type": "text/html; charset=utf-8" })
                .end("<!DOCTYPE html><title>Sign in to Slack</title>");
            return;
        }
        response
            .writeHead(200, {
                "content-type": file.mimetype,
                "content-length": String(file.content.byteLength),
            })
            .end(file.content);
    }

    private api(
        method: string,
        params: Params,
        request: IncomingMessage,
        response: ServerResponse,
    ): void {
        const token =
            (request.headers.authorization ?? "").replace(/^Bearer /, "") || params.token || "";
        const install = this.installs.find((item) => item.token === token) ?? null;
        this.calls.push({ method, teamId: install?.teamId ?? null, params: { ...params } });
        const queued = this.failures.findIndex(
            (failure) => failure.method === method || failure.method === "*",
        );
        if (queued >= 0) {
            const [{ error }] = this.failures.splice(queued, 1) as [FakeSlackFailure];
            if (typeof error === "string") {
                json(response, 200, { ok: false, error });
            } else if ("rateLimitedFor" in error) {
                json(
                    response,
                    429,
                    { ok: false, error: "ratelimited" },
                    {
                        "retry-after": String(error.rateLimitedFor),
                    },
                );
            } else {
                response.writeHead(error.status, { "content-type": "text/html" }).end("<html>");
            }
            return;
        }
        try {
            json(response, 200, {
                ok: true,
                ...this.answer(method, params, token, install),
            });
        } catch (error) {
            const api = (error as { api?: ApiError }).api;
            if (!api) {
                throw error;
            }
            json(response, 200, { ok: false, error: api.error, ...api.extra });
        }
    }

    private answer(
        method: string,
        params: Params,
        token: string,
        install: FakeSlackInstall | null,
    ): Record<string, unknown> {
        const bot = this.bot(install, token);
        const need = (scope: string) => {
            if (!bot.scopes.includes(scope)) {
                fail("missing_scope", { needed: scope, provided: bot.scopes.join(",") });
            }
        };
        switch (method) {
            case "chat.postMessage":
                return this.postMessage(bot, params, need);
            case "chat.update":
                return this.updateMessage(bot, params, need);
            case "chat.startStream":
                return this.startStream(bot, params, need);
            case "chat.appendStream":
                return this.appendStream(bot, params, need);
            case "chat.stopStream":
                return this.stopStream(bot, params, need);
            case "conversations.history":
            case "conversations.replies":
                return this.history(bot, method, params, need);
            case "views.open":
                return this.openView(bot, params);
            default:
                return fail("unknown_method", { req_method: method });
        }
    }

    private track(work: Promise<unknown>): void {
        const tracked = work.catch(() => undefined);
        this.inFlight.add(tracked);
        tracked.finally(() => this.inFlight.delete(tracked)).catch(() => undefined);
    }

    private bot(install: FakeSlackInstall | null, token: string): FakeSlackInstall {
        if (!token) {
            fail("not_authed");
        }
        if (!install) {
            fail("invalid_auth");
        }
        if (install.revoked) {
            fail(this.installFor(install.teamId) ? "token_revoked" : "account_inactive");
        }
        return install;
    }

    private visible(bot: FakeSlackInstall, id: string | undefined): FakeSlackChannel {
        const channel = this.channels.get(id ?? "");
        if (!channel || channel.teamId !== bot.teamId) {
            fail("channel_not_found");
        }
        if ((channel.isPrivate || channel.isIm) && !channel.members.has(bot.botUserId)) {
            fail("channel_not_found");
        }
        return channel;
    }

    private reachable(
        bot: FakeSlackInstall,
        id: string | undefined,
        need: (scope: string) => void,
    ): FakeSlackChannel {
        const person = this.users.get(id ?? "");
        if (person && person.teamId === bot.teamId) {
            return this.im(bot.teamId, person.id, bot.botUserId);
        }
        const channel = this.visible(bot, id);
        if (channel.isArchived) {
            fail("is_archived");
        }
        if (!channel.members.has(bot.botUserId)) {
            if (!bot.scopes.includes("chat:write.public")) {
                fail("not_in_channel");
            }
            need("chat:write.public");
        }
        return channel;
    }

    private postMessage(
        bot: FakeSlackInstall,
        params: Params,
        need: (scope: string) => void,
    ): Record<string, unknown> {
        need("chat:write");
        const channel = this.reachable(bot, params.channel, need);
        const blocks = parseJson<Record<string, unknown>[]>(params.blocks, "invalid_blocks") ?? [];
        const text = params.text ?? "";
        if (!text && blocks.length === 0) {
            fail("no_text");
        }
        if (text.length > 40_000) {
            fail("msg_too_long");
        }
        if (params.username || params.icon_url || params.icon_emoji) {
            need("chat:write.customize");
        }
        if (
            params.thread_ts &&
            !this.messages(channel.id).some((item) => item.ts === params.thread_ts)
        ) {
            fail("thread_not_found");
        }
        const message = this.store({
            channel: channel.id,
            teamId: bot.teamId,
            user: null,
            botId: bot.botId,
            username: params.username ?? null,
            iconUrl: params.icon_url ?? null,
            iconEmoji: params.icon_url ? null : (params.icon_emoji ?? null),
            text,
            blocks,
            threadTs: params.thread_ts ?? null,
            metadata:
                parseJson<NonNullable<FakeSlackMessage["metadata"]>>(
                    params.metadata,
                    "invalid_metadata_format",
                ) ?? null,
        });
        for (const listener of [...this.listeners]) {
            listener(message);
        }
        this.echo(bot, channel, { ...this.messageObject(message, false), channel: channel.id });
        return {
            channel: channel.id,
            ts: message.ts,
            message: this.messageObject(message, true),
        };
    }

    private updateMessage(
        bot: FakeSlackInstall,
        params: Params,
        need: (scope: string) => void,
    ): Record<string, unknown> {
        need("chat:write");
        const channel = this.visible(bot, params.channel);
        const message = this.message(channel.id, params.ts ?? "");
        if (message.botId !== bot.botId) {
            fail("cant_update_message");
        }
        if (message.streaming) {
            fail("streaming_state_conflict");
        }
        if ((params.text ?? "").length > 4000) {
            fail("msg_too_long");
        }
        const blocks = parseJson<Record<string, unknown>[]>(params.blocks, "invalid_blocks");
        message.text = params.text ?? message.text;
        if (blocks) {
            message.blocks = blocks;
        }
        message.edited = true;
        this.echo(bot, channel, {
            type: "message",
            subtype: "message_changed",
            message: this.messageObject(message, false),
            channel: channel.id,
            hidden: true,
            ts: this.ts(),
        });
        return { channel: channel.id, ts: message.ts, text: message.text };
    }

    private startStream(
        bot: FakeSlackInstall,
        params: Params,
        need: (scope: string) => void,
    ): Record<string, unknown> {
        need("chat:write");
        const channel = this.reachable(bot, params.channel, need);

        if (
            !params.thread_ts ||
            params.thread_ts === "0" ||
            !this.messages(channel.id).some((item) => item.ts === params.thread_ts)
        ) {
            fail("invalid_thread_ts");
        }
        if (!channel.isIm) {
            if (!params.recipient_user_id) {
                fail("missing_recipient_user_id");
            }
            if (!params.recipient_team_id) {
                fail("missing_recipient_team_id");
            }
        }
        const text = params.markdown_text ?? "";
        if (text.length > 12_000) {
            fail("msg_too_long");
        }
        const message = this.store({
            channel: channel.id,
            teamId: bot.teamId,
            user: null,
            botId: bot.botId,
            username: params.username ?? null,
            iconUrl: params.icon_url ?? null,
            text,
            threadTs: params.thread_ts,
        });
        message.streaming = true;
        message.chunks = text ? [text] : [];
        for (const listener of [...this.listeners]) {
            listener(message);
        }
        return { channel: channel.id, ts: message.ts };
    }

    private streamed(bot: FakeSlackInstall, params: Params): FakeSlackMessage {
        const channel = this.visible(bot, params.channel);
        const message = this.message(channel.id, params.ts ?? "");
        if (message.botId !== bot.botId) {
            fail("message_not_owned_by_app");
        }
        if (!message.streaming) {
            fail("message_not_in_streaming_state");
        }
        return message;
    }

    private appendStream(
        bot: FakeSlackInstall,
        params: Params,
        need: (scope: string) => void,
    ): Record<string, unknown> {
        need("chat:write");
        const message = this.streamed(bot, params);
        if (!params.markdown_text) {
            fail("markdown_text_or_chunks_required");
        }
        message.chunks = [...(message.chunks ?? []), params.markdown_text];
        message.text += params.markdown_text;
        return { channel: message.channel, ts: message.ts };
    }

    private stopStream(
        bot: FakeSlackInstall,
        params: Params,
        need: (scope: string) => void,
    ): Record<string, unknown> {
        need("chat:write");
        const message = this.streamed(bot, params);
        if (params.markdown_text) {
            message.chunks = [...(message.chunks ?? []), params.markdown_text];
            message.text += params.markdown_text;
        }
        const blocks = parseJson<Record<string, unknown>[]>(params.blocks, "invalid_blocks");
        if (blocks) {
            message.blocks = blocks;
        }
        const metadata = parseJson<NonNullable<FakeSlackMessage["metadata"]>>(
            params.metadata,
            "invalid_metadata_format",
        );
        if (metadata) {
            message.metadata = metadata;
        }
        message.streaming = false;
        return {
            channel: message.channel,
            ts: message.ts,
            message: {
                type: "message",
                subtype: "bot_message",
                text: message.text,
                bot_id: bot.botId,
                ts: message.ts,
            },
        };
    }

    private echo(
        bot: FakeSlackInstall,
        channel: FakeSlackChannel,
        event: Record<string, unknown>,
    ): void {
        const kind = this.kindOf(channel);
        const subscription =
            kind === "channel"
                ? "message.channels"
                : kind === "group"
                  ? "message.groups"
                  : "message.im";
        if (
            !this.echoBotMessages ||
            !this.subscriptions.has(subscription) ||
            !channel.members.has(bot.botUserId)
        ) {
            return;
        }
        this.track(
            this.deliverEvent(bot, { ...event, event_ts: String(event.ts), channel_type: kind }),
        );
    }

    private history(
        bot: FakeSlackInstall,
        method: string,
        params: Params,
        need: (scope: string) => void,
    ): Record<string, unknown> {
        const channel = this.visible(bot, params.channel);
        need(HISTORY_SCOPE[this.kindOf(channel)]);
        if (!channel.members.has(bot.botUserId)) {
            fail("not_in_channel");
        }
        const withMetadata = params.include_all_metadata === "true";
        const limit = Math.max(1, Math.min(Number(params.limit ?? 100) || 100, 999));
        const after = (message: FakeSlackMessage) =>
            !params.oldest || Number(message.ts) > Number(params.oldest);
        let found: FakeSlackMessage[];
        if (method === "conversations.replies") {
            const named = this.messages(channel.id).find((item) => item.ts === params.ts);
            const root = named?.threadTs
                ? this.messages(channel.id).find((item) => item.ts === named.threadTs)
                : named;
            if (!root) {
                fail("thread_not_found");
            }
            found = [root, ...this.messages(channel.id).filter((item) => item.threadTs === root.ts)]
                .filter(after)
                .slice(0, limit);
        } else {
            found = this.messages(channel.id)
                .filter((item) => item.threadTs === null && after(item))
                .reverse()
                .slice(0, limit);
        }
        return {
            messages: found.map((message) => this.messageObject(message, withMetadata)),
            has_more: false,
        };
    }

    private openView(bot: FakeSlackInstall, params: Params): Record<string, unknown> {
        const trigger = this.triggers.get(params.trigger_id ?? "");
        if (!trigger || trigger.teamId !== bot.teamId) {
            fail("invalid_arguments", {
                response_metadata: { messages: ["invalid `trigger_id`"] },
            });
        }
        if (trigger.used) {
            fail("exchanged_trigger_id");
        }
        if (Date.now() - trigger.at > TRIGGER_TTL_MS) {
            fail("expired_trigger_id");
        }
        const view = parseJson<Record<string, unknown>>(params.view, "invalid_arguments");
        const title = (view?.title as { text?: string } | undefined)?.text ?? "";
        if (
            !view ||
            view.type !== "modal" ||
            !title ||
            title.length > 24 ||
            !Array.isArray(view.blocks)
        ) {
            fail("invalid_arguments", {
                response_metadata: { messages: ["[ERROR] invalid modal view"] },
            });
        }
        trigger.used = true;
        const open: FakeSlackView = {
            id: this.id("V"),
            teamId: bot.teamId,
            userId: trigger.userId,
            view,
            open: true,
        };
        this.views.push(open);
        return { view: { ...view, id: open.id, team_id: bot.teamId, app_id: this.appId } };
    }
}
