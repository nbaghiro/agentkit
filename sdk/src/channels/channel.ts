import type { Audience } from "../storage/store.ts";
import type { Scope } from "../core/engine.ts";
import { AgentkitError } from "../core/errors.ts";
import type { FilledCard } from "./widgets.ts";

// Where a conversation lives on its platform, as JSON the channel owns, such as
// { team, conversation, thread } in Slack or { chat } in Linq.
export type Place = Readonly<Record<string, string>>;
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
// A file a person sent, or one a message carries. `url` may need the channel's `file` to read.
export type FileRef = { name: string; mime: string; url?: string; id?: string; size?: number };
export type ChannelCapabilities = {
    format: "markdown" | "mrkdwn" | "plain";
    maxChars: number;
    // With no buttons, sensitive approvals require a signed link.
    maxButtons: number;
    layouts: boolean;
    edit: boolean;
    stream: "native" | "edit" | false;
    receivesFiles: boolean;
    typing: boolean;
    // After STOP only notices may be sent, until START.
    optOut: boolean;
};
export type Keyword = "stop" | "start" | "help";
export type Keywords = Readonly<Record<Keyword, readonly string[]>>;
type From<P extends Place> = {
    // The platform's event id, so a retry of the same event is handled once.
    id: string;
    place: P;
    // The platform's id for the person, which `identify` maps to a user.
    sender: string;
    // The platform account the event came through, such as a Slack team or a Linq line.
    team?: string;
};
export type Verb = "approve" | "decline" | "answer" | "changes";
export type Incoming<P extends Place = Place> =
    | (From<P> & {
          type: "message";
          audience: Audience;
          // Start a run, or only record the message in the thread.
          addressed: boolean;
          text: string;
          files?: FileRef[];
      })
    | (From<P> & {
          type: "answer";
          wait: string;
          verb: Verb;
          value?: Json;
          reason?: string;
          // For "changes": asks the person for their note, such as in Slack's modal, once the
          // runtime has checked that they may answer. The note comes back as a decline.
          prompt?(): Promise<void>;
      })
    // A button on a widget that isn't a wait. It reaches the agent as a message.
    | (From<P> & { type: "press"; widget: string; action: string; label: string; value?: string })
    | (From<P> & { type: "reaction"; message: string; reaction: string })
    // Some platforms echo the send key in delivery receipts.
    | {
          type: "receipt";
          id: string;
          message: string;
          status: "delivered" | "read" | "failed";
          key?: string;
          reason?: string;
      };
export type Rendered =
    // Text already in the channel's format, with platform mentions escaped.
    | { type: "text"; text: string }
    // A widget drawn as the platform's own payload, such as Slack blocks, with its text form.
    | { type: "native"; widget: string; native: Json; text: string }
    | { type: "file"; name: string; mime: string; url: string }
    | { type: "status"; text: string };
export type Outbound = {
    // Stable across retries: use it as the idempotency key.
    key: string;
    channel: string;
    kind: "reply" | "wait" | "settled" | "widget" | "notice";
    // On a notice that answers STOP, START or HELP. Only these go out after an opt-out.
    keyword?: Keyword;
    thread: string;
    audience: Audience;
    // The agent speaking, for channels that show a name and face per agent.
    agent?: string;
    // The whole message as text in the channel's format.
    text: string;
    parts: Rendered[];
};
export type Sent = { ids: string[] };
export type SendContext = {
    key: string;
    scope: Scope;
    signal: AbortSignal;
    // The person sent STOP on this channel. A channel with opt-out refuses all but keyword replies.
    optedOut: boolean;
    // An earlier attempt of this send failed, so part of it may already be on the platform.
    retry: boolean;
};
export type Stream = {
    sent: Sent;
    append(text: string): Promise<void>;
    stop(text: string): Promise<Sent>;
};
// What a renderer may put on a button: an answer to the widget's own wait, or one of the
// widget's own actions. The runtime drops a native render that names anything else.
export type Action =
    | { wait: string; verb: Verb; value?: string }
    | { widget: string; action: string; value?: string };
export type RenderContext = {
    channel: string;
    capabilities: ChannelCapabilities;
    audience: Audience;
    // Escapes text for the platform, so it can't mention everyone or add markup.
    escape(text: string): string;
    // Model text (Markdown) in the channel's format, escaped.
    text(markdown: string): string;
};
// Draws a widget for one channel: the platform's payload with its text form, or text alone.
// Returning undefined passes the widget to the next way of drawing it.
export type Renderer = (
    data: Json,
    ctx: RenderContext,
) => { native: Json; text?: string } | string | undefined;
export type Renderers = Record<string, Renderer>;
export type { FilledCard, Layout } from "./widgets.ts";
// Texts from one person within this window start one run.
export type BatchWindow = `${number}${"ms" | "s" | "m"}`;

// See channelContract in @agentkit/sdk/testing for adapter requirements.
export interface Channel<P extends Place = Place> {
    // Lower-case letters, digits and "-". Threads it starts have ids "<name>:<thread(place)>".
    name: string;
    capabilities: ChannelCapabilities;
    // Checks the request's signature on the raw body, before anything is parsed.
    verify(request: Request, body: string): boolean | Promise<boolean>;
    // Reads a verified request: events to handle, or a response to give as it is (a URL check).
    parse(request: Request, body: string): Promise<Incoming<P>[] | Response>;
    thread(place: P): string;
    send(message: Outbound, place: P, ctx: SendContext): Promise<Sent>;
    edit?(sent: Sent, message: Outbound, place: P, ctx: SendContext): Promise<Sent>;
    typing?(place: P, on: boolean, ctx: SendContext): Promise<void>;
    stream?(place: P, ctx: SendContext): Promise<Stream>;
    // Reads a file a person sent, for platforms whose links need a token or expire. Refuse a
    // file whose size is over `max` before reading it.
    file?(file: FileRef, place: P, ctx: { signal: AbortSignal; max: number }): Promise<Uint8Array>;
    // The actions a native payload holds, so a renderer can't add one. Required with `layouts`
    // or `renderers`.
    actions?(native: Json): Action[];
    // Markdown from the model in the channel's own markup, when `capabilities.format` isn't
    // enough. Escape anything that could mention people.
    text?(markdown: string, ctx: RenderContext): string;
    renderers?: Renderers;
    layout?(card: FilledCard, ctx: RenderContext): Json;
    // Messages from one person within this window start one run. Off by default.
    batch?: BatchWindow;
    // The words for STOP, START and HELP, when `capabilities.optOut` is true. Default
    // `carrierKeywords`.
    keywords?: Keywords;
}

/** Why a send failed. `opted_out` and `rejected` aren't tried again. */
export class ChannelError extends Error {
    override name = "ChannelError";
    readonly kind: "opted_out" | "rejected" | "rate_limited" | "unavailable";
    // Seconds the platform asked to wait, from Retry-After.
    readonly retryAfter?: number;
    constructor(
        kind: ChannelError["kind"],
        message: string,
        options: { retryAfter?: number; cause?: unknown } = {},
    ) {
        super(message, options.cause === undefined ? undefined : { cause: options.cause });
        this.kind = kind;
        if (options.retryAfter !== undefined) this.retryAfter = options.retryAfter;
    }
}

const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const FORMATS = ["markdown", "mrkdwn", "plain"];
const invalid = (name: unknown, why: string) =>
    new AgentkitError("invalid_config", `Channel ${JSON.stringify(name)} ${why}`);
export function channel<P extends Place>(definition: Channel<P>): Channel<P> {
    const c: Partial<Channel<P>> | null =
        definition && typeof definition === "object" ? definition : null;
    if (!c || typeof c.name !== "string" || !NAME.test(c.name))
        throw invalid(c?.name, "needs a name of lower-case letters, digits and -");
    const can: Partial<ChannelCapabilities> | undefined = c.capabilities;
    if (
        !can ||
        !FORMATS.includes(String(can.format)) ||
        !Number.isSafeInteger(can.maxChars) ||
        (can.maxChars ?? 0) < 1 ||
        !Number.isSafeInteger(can.maxButtons) ||
        (can.maxButtons ?? -1) < 0 ||
        typeof can.layouts !== "boolean" ||
        typeof can.edit !== "boolean" ||
        (can.stream !== false && can.stream !== "native" && can.stream !== "edit") ||
        typeof can.receivesFiles !== "boolean" ||
        typeof can.typing !== "boolean" ||
        typeof can.optOut !== "boolean"
    )
        throw invalid(c.name, "needs every capability in capabilities");
    for (const key of ["verify", "parse", "thread", "send"] as const)
        if (typeof c[key] !== "function") throw invalid(c.name, `needs ${key}()`);
    const needs: [boolean, keyof Channel<P>][] = [
        [can.edit || can.stream === "edit", "edit"],
        [can.stream === "native", "stream"],
        [can.typing, "typing"],
        [can.layouts, "layout"],
        [can.layouts || c.renderers !== undefined, "actions"],
    ];
    for (const [needed, key] of needs)
        if (needed && typeof c[key] !== "function") throw invalid(c.name, `needs ${key}()`);
    if (c.renderers !== undefined)
        for (const [name, fn] of Object.entries(c.renderers))
            if (typeof fn !== "function") throw invalid(c.name, `renderer "${name}" isn't one`);
    if (c.text !== undefined && typeof c.text !== "function")
        throw invalid(c.name, "has a text that isn't a function");
    if (c.batch !== undefined && !/^\d+(ms|s|m)$/.test(c.batch))
        throw invalid(c.name, "batch must be a duration of ms, s or m");
    if (c.keywords !== undefined) {
        if (!can.optOut) throw invalid(c.name, "has keywords but no optOut in capabilities");
        const k: Partial<Record<Keyword, unknown>> = c.keywords;
        for (const word of ["stop", "start", "help"] as const) {
            const list = k[word];
            if (!Array.isArray(list) || !list.every((w) => typeof w === "string" && normal(w)))
                throw invalid(c.name, `needs a list of words for ${word} in keywords`);
        }
    }
    return definition;
}

// Carrier keywords, as Twilio also handles them. A message is a keyword when it is one of these
// words in any case, with spaces, hyphens and trailing punctuation ignored, so "Stop." and
// "opt-out" count.
export const carrierKeywords: Keywords = {
    stop: ["stop", "stopall", "unsubscribe", "cancel", "end", "quit", "optout", "revoke"],
    start: ["start", "unstop"],
    help: ["help", "info"],
};
const normal = (text: string) =>
    text
        .trim()
        .toLowerCase()
        .replace(/[\s.!?,;:'"]+$/u, "")
        .replace(/[\s-]/g, "");
export function keyword(text: string, words: Keywords = carrierKeywords): Keyword | undefined {
    const word = normal(text);
    if (!word) return undefined;
    for (const k of ["stop", "start", "help"] as const)
        if (words[k].some((w) => normal(w) === word)) return k;
    return undefined;
}
// Where a person's consent on a channel is stored: false after STOP, true after START.
export const consentKey = (channel: string) => "channel:" + channel + ":consent";
// A reply that answers a single open approval in a private chat.
export function yesNo(text: string): "yes" | "no" | undefined {
    const word = text
        .trim()
        .toLowerCase()
        .replace(/[\s.!?,;:'"]+$/u, "");
    return word === "yes" ? "yes" : word === "no" ? "no" : undefined;
}
/** A delivery's place in the channel's own type, when the delivery belongs to that channel. */
export function placeOf<P extends Place>(
    ch: Channel<P>,
    item: { channel?: string | undefined; place?: Place | undefined },
): P | undefined {
    return item.channel === ch.name && item.place ? (item.place as P) : undefined;
}
export async function readCapped(response: Response, max: number): Promise<Uint8Array> {
    if (Number(response.headers.get("content-length") ?? 0) > max) {
        await response.body?.cancel();
        throw new ChannelError("rejected", "The file is too large");
    }
    if (!response.body) return new Uint8Array();
    // Node's own Response types its body loosely; it carries bytes.
    const body = response.body as ReadableStream<Uint8Array>;
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > max) {
            await reader.cancel();
            throw new ChannelError("rejected", "The file is too large");
        }
        chunks.push(value);
    }
    return new Uint8Array(Buffer.concat(chunks));
}

export const RESERVED = ["slack", "linq", "web"];
