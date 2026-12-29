import { type Actor, view } from "../core/engine.ts";
import { AgentkitError, errorKind, log } from "../core/errors.ts";
import type { RuntimeConfig } from "../runtime.ts";
import type { Audience, Home, RunId, RunRecord, Store } from "../storage/store.ts";
import type { Delivery } from "../clients.ts";
import type { Widget } from "./widgets.ts";
import { ChannelError, consentKey, type Channel, type Outbound, type Sent } from "./channel.ts";
import {
    Hold,
    post,
    publicError,
    render,
    settledWidget,
    waitWidget,
    type Destination,
    type Part,
} from "./outbound.ts";
import { sent as sentRecord } from "../storage/records.ts";

type Shared = {
    store: Store;
    config: RuntimeConfig;
    channels: Map<string, Channel>;
    widgets: Map<string, Widget<unknown>>;
    outbound: boolean;
};
export const SWEEP_EVERY = 30_000;
// A delivery that fails is tried again after a growing pause, and kept as dead after the last
// attempt.
const DELIVERY_ATTEMPTS = 10;
const retryAt = (attempts: number) =>
    new Date(Date.now() + Math.min(SWEEP_EVERY * 2 ** (attempts - 1), 3_600_000)).toISOString();
// Logs a failed send and says when to try it again, or nothing once it has failed too often.
function failedSend(
    shared: Shared,
    previous: number,
    error: unknown,
    data: Record<string, unknown>,
): { error: string; retry?: string } {
    const attempts = previous + 1;
    // A person who opted out, or a send the platform refused, won't do better next time.
    if (
        error instanceof ChannelError &&
        (error.kind === "opted_out" || error.kind === "rejected")
    ) {
        log(
            shared,
            error.kind === "opted_out" ? "warn" : "error",
            "Delivery refused by the channel; it is not tried again",
            { ...data, attempts, err: error },
        );
        return { error: error.kind };
    }
    if (error instanceof ChannelError && error.retryAfter !== undefined) {
        log(shared, "warn", "Delivery was rate limited; it will be tried again", {
            ...data,
            attempts,
            err: error,
        });
        return {
            error: error.kind,
            retry: new Date(Date.now() + error.retryAfter * 1000).toISOString(),
        };
    }
    const last = attempts >= DELIVERY_ATTEMPTS;
    log(
        shared,
        last ? "error" : "warn",
        last
            ? `Delivery failed ${attempts} times; it is kept as dead and not tried again`
            : "Delivery failed; it will be tried again",
        { ...data, attempts, err: error },
    );
    return { error: errorKind(error), ...(last ? {} : { retry: retryAt(attempts) }) };
}
// Where a thread's deliveries go: back where a cross-channel message came from (`via`), or the
// thread's own channel and place. A run from one channel never posts to another's thread.
export async function destination(
    shared: Shared,
    r: { scope: Actor; thread?: string; audience?: Audience; origin?: string; via?: Home },
): Promise<{ home?: Home; refused?: string }> {
    if (!r.thread) return {};
    if (r.via) return { home: r.via };
    const origin = r.origin;
    const owner = r.audience === "shared" ? { workspace: r.scope.workspace, user: "" } : r.scope;
    const info = await shared.store.thread(owner, r.thread);
    const home =
        info?.channel !== undefined
            ? { channel: info.channel, place: info.place ?? {} }
            : undefined;
    if (origin && home && home.channel !== origin)
        return { refused: "The thread belongs to the " + home.channel + " channel" };
    if (origin && !home)
        return { refused: "The thread has no place on the " + origin + " channel" };
    return home ? { home } : {};
}
const SENT = "channel:sent:";
// Only a channel with opt-out reads consent, and only the person's consent on that channel.
export async function optedOut(shared: Shared, scope: Actor, channel: Channel) {
    if (!channel.capabilities.optOut) return false;
    return (await shared.store.read<boolean>(scope, consentKey(channel.name))) === false;
}
// The parts a delivery shows: a reply's text, a wait as its widget, a settled wait, a notice. A
// failed run says what happened in fixed words; the error's own text stays in the logs.
function partsOf(shared: Shared, item: Delivery, ch: Channel): Part[] {
    switch (item.type) {
        case "reply": {
            if (item.shown) return [];
            const text =
                item.result.text ||
                (item.result.status === "failed" || item.result.status === "limit"
                    ? publicError(item.result.code)
                    : "");
            return text ? [{ type: "text", text }] : [];
        }
        case "wait": {
            // A signed link answers as the person, so it goes only where they alone read it and
            // only to a channel with no buttons.
            const links =
                ch.capabilities.maxButtons === 0 && item.audience !== "shared"
                    ? shared.config.approvalLinks
                    : undefined;
            return [
                waitWidget(
                    item.wait,
                    item.agent,
                    { workspace: item.scope.workspace, user: item.scope.user ?? "" },
                    links,
                ),
            ];
        }
        case "settled":
            return [settledWidget(item.wait, item.status)];
        case "notice":
            return [{ type: "text", text: item.text }];
        case "widget":
            return [
                {
                    type: "widget",
                    name: item.name,
                    data: item.data,
                    ...(item.callId ? { id: item.callId } : {}),
                },
            ];
    }
}
// A live message recorded this recently may still be streaming in another runtime.
const LIVE_FOR = 120_000;
// The reply waits for its streamed message to close. Nothing is recorded, so the runtime that
// streams it sends the reply as soon as the stream ends.
class StillLive extends Error {
    override name = "StillLive";
}
type SentState = { ids: string[]; live?: number };
// Draws a delivery for its channel and sends it once. A settled wait edits its card, and a reply
// edits the message streamed while the run went, where the channel can edit.
async function sendTo(
    shared: Shared,
    dest: Destination,
    item: Delivery,
    scope: Actor,
    signal: AbortSignal,
    retry: boolean,
) {
    const audience = item.audience ?? "private";
    const drawn = render(partsOf(shared, item, dest.channel), {
        channel: dest.channel,
        renderers: shared.config.renderers?.[dest.channel.name],
        widgets: shared.widgets,
        audience,
        log: (message, data) => log(shared, "warn", message, data),
    });
    if (!drawn.parts.length) return;
    const message: Outbound = {
        key: item.id,
        channel: dest.channel.name,
        kind: item.type,
        ...(item.type === "notice" && item.keyword ? { keyword: item.keyword } : {}),
        thread: item.thread ?? "",
        audience,
        ...("agent" in item ? { agent: item.agent } : {}),
        ...drawn,
    };
    const out = () => optedOut(shared, scope, dest.channel);
    const warn = (text: string, data: Record<string, unknown>) => log(shared, "warn", text, data);
    if (item.type === "notice") {
        await post(dest, message, { scope, signal, optedOut: out, retry }, undefined, warn);
        return;
    }
    const key = SENT + item.run;
    const record = await shared.store.read<Record<string, unknown>>(scope, key);
    const sent = record && typeof record === "object" ? record : {};
    if (sent[item.id]) return;
    if (shared.config.beforeSend) {
        const decision = await shared.config.beforeSend(
            structuredClone(message),
            view(scope),
            structuredClone(dest.place),
        );
        if (decision === "drop") return;
        if (
            typeof decision === "object" &&
            decision.holdUntil instanceof Date &&
            Number.isFinite(decision.holdUntil.getTime())
        )
            throw new Hold(decision.holdUntil);
        if (decision !== "send")
            throw new AgentkitError(
                "invalid_config",
                "beforeSend must return send, drop or { holdUntil } with a valid date",
            );
    }
    // A reply edits what streamed; a wait or widget posts on its own and leaves the streamed text
    // as it is, so the reply after it posts fresh.
    const streamed = isSent(sent.stream) ? sent.stream : undefined;
    if (item.type === "reply" && streamed?.live && Date.now() - streamed.live < LIVE_FOR)
        throw new StillLive("The streamed message is still open");
    const earlier =
        item.type === "settled"
            ? sent["wait:" + item.wait.id]
            : item.type === "reply"
              ? streamed
              : undefined;
    const replace = earlier === undefined ? undefined : { ids: sentRecord(earlier).ids };
    const result = await post(
        dest,
        message,
        { scope, signal, optedOut: out, retry },
        replace,
        warn,
    );
    await shared.store.update<Record<string, unknown>>(scope, key, (current = {}) => {
        const { stream: _stream, ...rest } = current;
        return {
            ...(item.type === "settled" ? current : rest),
            [item.id]: result,
            ...(item.type === "wait" ? { ["wait:" + item.wait.id]: result } : {}),
        };
    });
}
const isSent = (value: unknown): value is SentState =>
    typeof value === "object" &&
    value !== null &&
    "ids" in value &&
    Array.isArray(value.ids) &&
    value.ids.every((id) => typeof id === "string");
// Records the message a run shows live: `live` while it may still be streaming, so a delivery
// from another runtime waits for it to end rather than post the reply again.
export async function recordLive(shared: Shared, r: RunRecord, sent: Sent, live: boolean) {
    await shared.store.update<Record<string, unknown>>(r.scope, SENT + r.id, (current = {}) => ({
        ...current,
        stream: { ids: sent.ids, ...(live ? { live: Date.now() } : {}) },
    }));
}
// Sends a delivery: to its thread's registered channel, or to `deliver`.
async function dispatch(
    shared: Shared,
    item: Delivery,
    home: Home | undefined,
    scope: Actor,
    signal: AbortSignal,
    retry = false,
) {
    const ch = home && shared.channels.get(home.channel);
    if (ch && home)
        return sendTo(shared, { channel: ch, place: home.place }, item, scope, signal, retry);
    const send = shared.config.deliver;
    if (send)
        await send(
            structuredClone({
                ...item,
                ...(home ? { channel: home.channel, place: home.place } : {}),
            }),
        );
}
// Sends a channel's notice if it is due, one runtime at a time per notice.
export async function deliverNotice(shared: Shared, id: string) {
    if (!shared.outbound) return;
    const app = shared.config.app ?? "";
    const [first] = await shared.store.notices({ id, app });
    if (!first) return;
    await shared.store.serial(first.scope.workspace, "notice:" + id, async (held) => {
        const [n] = await shared.store.notices({ id, app });
        if (!n || held.aborted) return;
        try {
            const { home } = await destination(shared, n);
            await dispatch(
                shared,
                {
                    type: "notice",
                    id: n.id,
                    scope: view(n.scope),
                    thread: n.thread,
                    audience: n.audience,
                    text: n.text,
                    ...(n.keyword ? { keyword: n.keyword } : {}),
                },
                home,
                n.scope,
                held,
                n.attempts > 0,
            );
        } catch (error) {
            const failure = failedSend(shared, n.attempts, error, { notice: n.id });
            if (!held.aborted) await shared.store.noticed(n.id, failure);
            return;
        }
        if (!held.aborted) await shared.store.noticed(n.id);
    });
}
export function threadOwner(r: RunRecord): Actor {
    return r.audience === "shared" ? { workspace: r.scope.workspace, user: "" } : r.scope;
}
// A retry or hold delays later deliveries in this conversation only.
export async function deliverPending(shared: Shared, run: RunId) {
    if (!shared.outbound) return;
    const app = shared.config.app ?? "";
    const [first] = await shared.store.outbox({ run, app });
    if (!first) return;
    let thread: { thread: string; owner: Actor } | undefined;
    const finished = await shared.store.serial(
        first.scope.workspace,
        "deliver:" + run,
        async (held) => {
            const items = await shared.store.outbox({ run, app });
            const owner = items[0] && (await shared.store.get(items[0].scope, run));
            if (owner?.thread) {
                thread = { thread: owner.thread, owner: threadOwner(owner) };
                for (let after: { run: string; seq: number } | undefined; ;) {
                    const older = await shared.store.outbox({
                        ...thread,
                        app,
                        ...(after ? { after } : {}),
                    });
                    if (
                        older.some(
                            (o) =>
                                o.created < owner.created ||
                                (o.created === owner.created && o.run < run),
                        )
                    )
                        return false;
                    const last = older.at(-1);
                    if (!last) break;
                    after = { run: last.run, seq: last.seq };
                }
            }
            for (const item of items) {
                if (held.aborted || !item.due) return false;
                const r = await shared.store.get(item.scope, item.run);
                const [event] = await shared.store.events(item.scope, item.run, {
                    after: item.seq - 1,
                    limit: 1,
                });
                if (!r || !event || event.seq !== item.seq) {
                    await shared.store.delivered(item.run, item.seq);
                    continue;
                }
                const target = await destination(shared, r);
                if (target.refused) {
                    log(shared, "error", "Delivery refused: " + target.refused, {
                        run: item.run,
                        seq: item.seq,
                    });
                    await shared.store.undelivered(item.run, item.seq, { error: target.refused });
                    continue;
                }
                const placed = {
                    id: item.run + ":" + item.seq,
                    run: r.id,
                    agent: r.agent,
                    scope: view(r.scope),
                    ...(r.thread === undefined ? {} : { thread: r.thread }),
                    ...(r.audience === undefined ? {} : { audience: r.audience }),
                };
                // An agent that shows its output replies with the widget just before its end.
                const [before] =
                    event.type === "done" && item.seq > 1
                        ? await shared.store.events(item.scope, item.run, {
                              after: item.seq - 2,
                              limit: 1,
                          })
                        : [];
                const shown = before?.type === "widget" && !before.callId;
                const delivery: Delivery | undefined =
                    event.type === "done"
                        ? {
                              ...placed,
                              type: "reply",
                              result: event.result,
                              ...(shown ? { shown: true } : {}),
                          }
                        : event.type === "widget"
                          ? {
                                ...placed,
                                type: "widget",
                                name: event.name,
                                data: event.data,
                                ...(event.callId ? { callId: event.callId } : {}),
                            }
                          : event.type !== "wait"
                            ? undefined
                            : event.wait.status === "open"
                              ? { ...placed, type: "wait", wait: event.wait }
                              : {
                                    ...placed,
                                    type: "settled",
                                    status: event.wait.status,
                                    wait: event.wait,
                                };
                try {
                    if (delivery)
                        await dispatch(
                            shared,
                            delivery,
                            target.home,
                            r.scope,
                            held,
                            item.attempts > 0,
                        );
                } catch (error) {
                    if (error instanceof StillLive) return false;
                    const failure =
                        error instanceof Hold
                            ? { error: "held", retry: error.until.toISOString(), hold: true }
                            : failedSend(shared, item.attempts, error, {
                                  run: item.run,
                                  seq: item.seq,
                              });
                    if (!held.aborted) await shared.store.undelivered(item.run, item.seq, failure);
                    // A dead entry no longer holds back the ones after it.
                    if (failure.retry === undefined) continue;
                    return false;
                }
                if (held.aborted) return false;
                await shared.store.delivered(item.run, item.seq);
            }
            return true;
        },
    );
    // Newer runs in the thread waited for this one.
    if (finished && thread)
        for (const o of await shared.store.outbox({ ...thread, app }))
            if (o.run !== run)
                await deliverPending(shared, o.run).catch((error: unknown) =>
                    log(shared, "warn", "Delivery failed", { run: o.run, err: error }),
                );
}
