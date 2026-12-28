import {
    ChannelError,
    type Channel,
    type Json,
    type Outbound,
    type Place,
    type RenderContext,
    type Rendered,
    type Renderers,
    type Sent,
    type Stream,
} from "./channel.ts";
import type { Audience, Result, RunEvent, Wait, WaitStatus } from "../storage/store.ts";
import type { ErrorCode } from "../core/errors.ts";
import type { Actor } from "../core/engine.ts";
import { escapeSlack, toMrkdwn, toPlain } from "./format.ts";
import {
    BUILT_INS,
    allowed,
    fill,
    fillLayout,
    within,
    type FilledCard,
    type Widget,
} from "./widgets.ts";
import { signLink, type Links } from "./web.ts";

// A message's content before any channel draws it. The web page gets these parts as they are.
export type Part =
    | { type: "text"; text: string }
    | { type: "file"; name: string; mime: string; url: string }
    | { type: "status"; text: string }
    // `id` names the widget so a later one with the same id replaces it, such as a settled wait.
    | { type: "widget"; name: string; data: Json; id?: string };

// What the web handler streams to the page: run events as parts, with waits as widgets.
export type ChatEvent = { run: string; seq: number } & (
    | { type: "start" }
    | { type: "text"; delta: string }
    | { type: "status"; text: string; callId?: string }
    | {
          type: "widget";
          name: string;
          id?: string;
          data: Json;
          text: string;
          waiting?: boolean;
          card?: FilledCard;
      }
    // A model call ended; text after an `error` with willRetry replaces what followed the last one.
    | { type: "step" }
    | { type: "error"; code: ErrorCode; message: string; willRetry?: true }
    | { type: "done"; result: Result }
);
// What people are told when a run fails: the provider's own words can name accounts or limits,
// so they stay in the logs.
const FAILURES: Partial<Record<ErrorCode, string>> = {
    cost_limit: "This stopped at its spending limit before it finished.",
    time_limit: "This took too long and was stopped.",
    step_limit: "This needed more steps than it may take and was stopped.",
    context_window: "This conversation is too long to continue. Please start a new one.",
    interrupted: "This was interrupted before it finished. Please try again.",
    model_refused: "The model declined to answer this.",
};
export const publicError = (code: ErrorCode | undefined) =>
    (code && FAILURES[code]) || "Something went wrong. Please try again.";
// Effects a typed YES may approve. Paying and deleting need a button or a signed link.
const TYPED: readonly string[] = ["read", "write", "send"];
export const typedYes = (w: Wait) => w.kind === "approval" && TYPED.includes(w.effect);
const clip = (text: string, max: number) =>
    text.length > max ? text.slice(0, max - 1) + "…" : text;
function preview(input: unknown) {
    if (typeof input === "string") return clip(input, 1500);
    const json = JSON.stringify(input, null, 2);
    return json === undefined || json === "{}" ? "" : clip(json, 1500);
}
/**
 * A wait as a built-in widget. Its words come from the wait and the agent's name, never from the
 * model's text, so a reply can't dress up what is being approved.
 */
export function waitWidget(
    wait: Wait,
    agent: string,
    person: Actor,
    links: Links | undefined,
): Part & { type: "widget" } {
    const base = {
        wait: wait.id,
        agent,
        tool: wait.tool,
        effect: wait.effect,
        expires: wait.expires,
    };
    switch (wait.kind) {
        case "approval": {
            const summary =
                wait.review === "output"
                    ? `${agent} wants you to review what ${wait.tool} returned.`
                    : wait.review === "reply"
                      ? `${agent} wants you to review its reply.`
                      : wait.connection
                        ? `${agent} wants to use ${wait.tool} via ${wait.connection}.`
                        : `${agent} wants to use ${wait.tool}.`;
            const signed = links ? signLink(links, wait.id, person, wait.expires) : undefined;
            const answer = typedYes(wait)
                ? "Reply YES to approve or NO to decline."
                : signed
                  ? "Approve or decline here: " + signed
                  : "Approve or decline it in the app.";
            return {
                type: "widget",
                name: "approval",
                id: wait.id,
                data: {
                    ...base,
                    title: `${agent} needs approval`,
                    summary,
                    input: preview(wait.input),
                    answer,
                    ...(signed ? { url: signed } : {}),
                    ...(wait.approvers ? { approvers: wait.approvers } : {}),
                    ...(wait.review ? { review: wait.review } : {}),
                },
            };
        }
        case "question": {
            const asked =
                wait.input && typeof wait.input === "object" && "question" in wait.input
                    ? String(wait.input.question)
                    : preview(wait.input);
            const options =
                wait.input && typeof wait.input === "object" && "options" in wait.input
                    ? wait.input.options
                    : undefined;
            // A question with a few answers to pick from shows them as choices.
            if (Array.isArray(options) && options.every((o) => typeof o === "string"))
                return {
                    type: "widget",
                    name: "choices",
                    id: wait.id,
                    data: {
                        ...base,
                        title: `${agent} has a question`,
                        prompt: asked,
                        options: options.map((o) => ({ label: o, value: o })),
                    },
                };
            return {
                type: "widget",
                name: "question",
                id: wait.id,
                data: { ...base, title: `${agent} has a question`, question: asked },
            };
        }
        case "connection":
            return {
                type: "widget",
                name: "connection",
                id: wait.id,
                data: {
                    ...base,
                    title: `${agent} needs an account`,
                    summary: `${agent} needs you to connect an account before it can use ${wait.tool}.`,
                },
            };
    }
}
const OUTCOMES: Record<Exclude<WaitStatus, "open">, string> = {
    approved: "Approved.",
    declined: "Declined.",
    answered: "Answered.",
    expired: "This request expired before anyone answered.",
    cancelled: "This request was withdrawn.",
};
// The outcome names no one: the user id that answered is often an email or database id. `by` is in
// the data, so a renderer can show a display name.
export function settledWidget(
    wait: Wait,
    status: Exclude<WaitStatus, "open">,
): Part & { type: "widget" } {
    const by = wait.answer?.by;
    const outcome = OUTCOMES[status];
    return {
        type: "widget",
        name: "settled",
        id: wait.id,
        data: {
            wait: wait.id,
            status,
            outcome,
            summary: `${wait.tool}: ${outcome}`,
            ...(by ? { by } : {}),
        },
    };
}

type Draw = {
    channel: Channel;
    // Your own renderers for this channel, by widget name.
    renderers?: Renderers | undefined;
    widgets: ReadonlyMap<string, Widget<unknown>>;
    audience: Audience;
    log(message: string, data: Record<string, unknown>): void;
};
const TEXT: Record<Channel["capabilities"]["format"], (markdown: string) => string> = {
    markdown: (t) => t,
    mrkdwn: toMrkdwn,
    plain: toPlain,
};
// Platform escaping for values filled into a widget's text and layout.
const ESCAPE: Record<Channel["capabilities"]["format"], (text: string) => string> = {
    markdown: (t) => t,
    mrkdwn: escapeSlack,
    plain: (t) => t,
};
export function widgetOf(
    name: string,
    widgets: ReadonlyMap<string, Widget<unknown>>,
): Widget<unknown> | undefined {
    return Object.hasOwn(BUILT_INS, name) ? BUILT_INS[name] : widgets.get(name);
}
/** A widget's text form and, when it has a layout, its filled card, for the web page. */
export function plainWidget(
    name: string,
    data: Json,
    widgets: ReadonlyMap<string, Widget<unknown>>,
): { text: string; card?: FilledCard } {
    const w = widgetOf(name, widgets);
    if (!w) return { text: "" };
    return {
        text: fill(w.text, data),
        ...(w.layout ? { card: fillLayout(name, w.layout, data, (t) => t) } : {}),
    };
}
/**
 * Draws parts for a channel. A widget takes the first of: your renderer for it on this channel,
 * the channel's own renderer, its layout when the channel draws layouts, and its required text.
 * A native render that holds an action the widget doesn't allow is dropped.
 */
export function render(parts: Part[], d: Draw): { text: string; parts: Rendered[] } {
    const { channel: ch } = d;
    const textOf = (markdown: string) =>
        ch.text ? ch.text(markdown, ctx) : TEXT[ch.capabilities.format](markdown);
    const escape = ESCAPE[ch.capabilities.format];
    const ctx: RenderContext = {
        channel: ch.name,
        capabilities: ch.capabilities,
        audience: d.audience,
        escape,
        text: textOf,
    };
    const drawn = parts.flatMap((p): Rendered[] => {
        switch (p.type) {
            case "text":
                return p.text.trim() ? [{ type: "text", text: textOf(p.text) }] : [];
            case "status":
                return [{ type: "status", text: escape(p.text) }];
            case "file":
                return [p];
            case "widget":
                return [widgetPart(p)];
        }
    });
    function widgetPart(p: Part & { type: "widget" }): Rendered {
        const w = widgetOf(p.name, d.widgets);
        if (!w) {
            d.log("Unknown widget; sent nothing for it", { widget: p.name });
            return { type: "text", text: "" };
        }
        const text = fill(w.text, p.data, escape);
        const permitted = allowed(p.name, p.data, w.layout);
        for (const fn of [d.renderers?.[p.name], ch.renderers?.[p.name]]) {
            const out = fn?.(p.data, ctx);
            if (typeof out === "string") return { type: "text", text: out };
            if (!out) continue;
            if (ch.actions && !within(ch.actions(out.native), permitted)) {
                d.log("A renderer added an action the widget doesn't allow; using the next way", {
                    widget: p.name,
                    channel: ch.name,
                });
                continue;
            }
            return { type: "native", widget: p.name, native: out.native, text: out.text ?? text };
        }
        if (ch.capabilities.layouts && ch.layout && w.layout)
            return {
                type: "native",
                widget: p.name,
                native: ch.layout(fillLayout(p.name, w.layout, p.data, escape), ctx),
                text,
            };
        return { type: "text", text };
    }
    const kept = drawn.filter((p) => p.type !== "text" || p.text);
    return { text: kept.map((p) => ("text" in p ? p.text : p.name)).join("\n\n"), parts: kept };
}

/** Thrown by a `beforeSend` hold, so the outbox tries again then without counting a failure. */
export class Hold extends Error {
    override name = "Hold";
    readonly until: Date;
    constructor(until: Date) {
        super("Held until " + until.toISOString());
        this.until = until;
    }
}
export type Destination = { channel: Channel; place: Place };
// Sends a drawn message, editing an earlier one when `replace` names it and the channel can. An
// edit the platform refuses, such as of a message someone deleted, is sent as a new message.
export async function post(
    dest: Destination,
    message: Outbound,
    ctx: {
        scope: Actor;
        signal: AbortSignal;
        optedOut: boolean | (() => Promise<boolean>);
        retry?: boolean;
    },
    replace?: Sent,
    log?: (message: string, data: Record<string, unknown>) => void,
): Promise<Sent> {
    const send = {
        key: message.key,
        scope: ctx.scope,
        signal: ctx.signal,
        optedOut: typeof ctx.optedOut === "function" ? await ctx.optedOut() : ctx.optedOut,
        retry: ctx.retry ?? false,
    };
    const { channel: ch } = dest;
    if (send.optedOut && !message.keyword)
        throw new ChannelError("opted_out", "The person has opted out of messages");
    if (replace && ch.edit && replace.ids.length)
        try {
            return await ch.edit(replace, message, dest.place, send);
        } catch (error) {
            if (!(error instanceof ChannelError) || error.kind !== "rejected") throw error;
            if (typeof ctx.optedOut === "function" && (await ctx.optedOut()) && !message.keyword)
                throw new ChannelError("opted_out", "The person has opted out of messages");
            log?.("An edit was refused; sending a new message", {
                channel: ch.name,
                key: message.key,
                err: error,
            });
        }
    return ch.send(message, dest.place, send);
}

type LiveOptions = {
    optedOut?: () => Promise<boolean>;
    dest: Destination;
    scope: Actor;
    key: string;
    thread: string;
    audience: Audience;
    agent: string;
    // Whether to show the reply as it is written.
    stream: boolean;
    // Whether to show typing.
    typing: boolean;
    draw: Omit<Draw, "channel" | "audience">;
    signal: AbortSignal;
    // Called once a live message exists on the platform, so the final reply can find it even if
    // another runtime delivers it.
    started(sent: Sent): Promise<void>;
};
const EDIT_EVERY = 1_000;
const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
        const done = () => {
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(done, ms);
        signal.addEventListener("abort", done, { once: true });
    });
/**
 * Shows a run on its channel while it goes: typing, then the reply as it is written, by the
 * platform's own streaming or by posting and editing. The final reply later edits what this
 * posted, so `end` returns it.
 */
export function live(o: LiveOptions) {
    const { channel: ch, place } = o.dest;
    const ctx = {
        key: o.key + ":live",
        scope: o.scope,
        signal: o.signal,
        optedOut: false,
        retry: false,
    };
    let mode: "native" | "edit" | false = o.stream ? ch.capabilities.stream : false;
    let text = "";
    let shown = "";
    // Text not yet appended to the platform's stream.
    let pending = "";
    let appending = false;
    // A model call ended, so the next text starts a new paragraph.
    let gap = false;
    let stream: Stream | undefined;
    let sent: Sent | undefined;
    let last = 0;
    let limitedUntil = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let chain = Promise.resolve();
    const fail = (what: string) => (error: unknown) =>
        o.draw.log(what, { channel: ch.name, thread: o.thread, err: error });
    const queue = (fn: () => Promise<void>, what: string) => {
        chain = chain.then(fn).catch(fail(what));
    };
    const limited = (error: unknown) =>
        error instanceof ChannelError && error.kind === "rate_limited"
            ? (error.retryAfter ?? 1) * 1000
            : 0;
    const message = (): Outbound => ({
        key: ctx.key,
        channel: ch.name,
        kind: "reply",
        thread: o.thread,
        audience: o.audience,
        agent: o.agent,
        ...render([{ type: "text", text }], { ...o.draw, channel: ch, audience: o.audience }),
    });
    async function started(made: Sent) {
        await o.started(made).catch(fail("Couldn't record a live message"));
    }
    async function flush() {
        timer = undefined;
        if (!text.trim() || text === shown || mode !== "edit") return;
        const wait = limitedUntil - Date.now();
        if (wait > 0) return schedule();
        if (o.optedOut && (await o.optedOut())) return;
        const showing = text;
        try {
            if (sent && ch.edit) sent = await ch.edit(sent, message(), place, ctx);
            else {
                sent = await ch.send(message(), place, ctx);
                await started(sent);
            }
            shown = showing;
        } catch (error) {
            const pause = limited(error);
            if (!pause) throw error;
            limitedUntil = Date.now() + pause;
            schedule();
        } finally {
            last = Date.now();
        }
    }
    function schedule() {
        if (timer || o.signal.aborted) return;
        const wait = Math.max(0, last + EDIT_EVERY - Date.now(), limitedUntil - Date.now());
        timer = setTimeout(() => queue(flush, "A live edit failed"), wait);
    }
    // Appends what built up since the last append, so a fast model makes few platform calls.
    async function append() {
        try {
            while (pending && mode === "native" && open?.stream && !o.signal.aborted) {
                const take = pending;
                pending = "";
                try {
                    if (o.optedOut && (await o.optedOut())) return;
                    if (!stream) {
                        stream = await open.stream(place, ctx);
                        await started(stream.sent);
                        if (o.optedOut && (await o.optedOut())) return;
                    }
                    await stream.append(take);
                    shown += take;
                } catch (error) {
                    const pause = limited(error);
                    if (pause && stream) {
                        pending = take + pending;
                        await sleep(pause, o.signal);
                        continue;
                    }
                    fail("Streaming failed; editing instead")(error);
                    pending = "";
                    mode = ch.edit ? "edit" : false;
                    await toEdits().catch(fail("Ending a stream failed"));
                    await flush();
                }
            }
        } finally {
            appending = false;
        }
    }
    // The platform's stream failed or a model call starts over: what is shown becomes a message
    // that later text edits. The caller has already left native mode.
    async function toEdits() {
        const current = stream;
        stream = undefined;
        if (current && !(o.optedOut && (await o.optedOut()))) sent = await current.stop(shown);
    }
    const typing = o.typing && ch.capabilities.typing && ch.typing ? ch : undefined;
    const open = ch.stream ? ch : undefined;
    if (typing?.typing)
        queue(async () => {
            if (o.optedOut && (await o.optedOut())) return;
            await typing.typing?.(place, true, ctx);
        }, "Typing failed");
    return {
        event(e: RunEvent) {
            if (e.parent) return;
            if (e.type === "step" && text) gap = true;
            if (e.type === "text" && mode) {
                const delta = (gap && !text.endsWith("\n") ? "\n\n" : "") + e.delta;
                gap = false;
                text += delta;
                if (mode === "edit") return schedule();
                pending += delta;
                if (appending) return;
                appending = true;
                queue(append, "Streaming failed");
            }
            if (e.type === "error" && e.willRetry) {
                text = "";
                pending = "";
                gap = false;
                if (mode === "native") mode = ch.edit ? "edit" : false;
                queue(toEdits, "Ending a stream failed");
            }
        },
        // Stops the stream and returns the message the final reply should replace.
        async end(): Promise<Sent | undefined> {
            if (timer) clearTimeout(timer);
            timer = undefined;
            queue(async () => {
                if (stream) {
                    const current = stream;
                    stream = undefined;
                    if (!(o.optedOut && (await o.optedOut()))) sent = await current.stop(text);
                } else await flush();
            }, "Ending a stream failed");
            await chain;
            return sent;
        },
        async close() {
            if (typing?.typing) await typing.typing(place, false, ctx).catch(fail("Typing failed"));
        },
    };
}
