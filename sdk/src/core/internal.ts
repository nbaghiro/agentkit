import { AgentkitError } from "./errors.ts";
import type { Actor } from "./engine.ts";
import type { Audience, Home, Notice, Store, ThreadInfo, RunId } from "../storage/store.ts";
import type { Answer, Delivery, UserClient } from "../clients.ts";
import type { Channel } from "../channels/channel.ts";
import type { Links } from "../channels/web.ts";
import type { Widget } from "../channels/widgets.ts";

export type Internals = {
    app?: string;
    store: Store;
    deliver: ((item: Delivery) => Promise<void>) | undefined;
    // A registered channel by name, or the default web channel.
    channel(name: string): Channel | undefined;
    links: Links | undefined;
    widgets: ReadonlyMap<string, Widget<unknown>>;
    // Creates a channel's thread with its home, or returns the thread as it is.
    open(scope: Actor, thread: string, audience: Audience, home: Home): Promise<ThreadInfo>;
    // A person's client for a channel handler. With `via`, its runs may continue a thread of
    // another channel and reply where the message came from.
    client(scope: Actor, origin: string, via?: Home, run?: RunId): UserClient;
    maxInput: number;
    maxFiles: number;
    // Keeps a channel's own message in the outbox and tries to send it now.
    notice(notice: Omit<Notice, "app">): Promise<void>;
    log(level: "warn" | "error", message: string, data: Record<string, unknown>): void;
    // Resolves once a run is recorded where it will survive this process (durable), or started.
    accepted(run: object): Promise<void>;
    // Calls `fn` after `ms`, unless the runtime closes first.
    later(ms: number, fn: () => void): void;
    answerable(actor: Actor, id: string): Promise<boolean>;
    // Settles a wait and returns once that is saved; the run continues in the background.
    settle(
        actor: Actor,
        id: string,
        action: "approved" | "declined" | "answered",
        value?: unknown,
    ): Promise<Answer>;
};
const registry = new WeakMap<object, Internals>();
export function register(runtime: object, internals: Internals) {
    registry.set(runtime, internals);
}
export function internals(runtime: object): Internals {
    const found = registry.get(runtime);
    if (!found)
        throw new AgentkitError("invalid_config", "Expected a runtime made by createRuntime");
    return found;
}
