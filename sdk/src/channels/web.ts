import { createHmac, timingSafeEqual } from "node:crypto";
import { channel, type Channel } from "./channel.ts";
import { AgentkitError } from "../core/errors.ts";
import type { Actor } from "../core/engine.ts";

export type WebPlace = { thread: string };
// Signed links let a person approve from a channel with no buttons, such as SMS, on your page at
// `url`. The link carries `wait` and `token` in its fragment, which browsers never send to a
// server, and your page posts the answer to the web handler with the token.
export type Links = { url: string; secret: string };

/** Checks `approvalLinks` at startup. */
export function checkLinks(links: Links) {
    const { url, secret }: Partial<Record<keyof Links, unknown>> = links ?? {};
    if (typeof url !== "string" || !/^https?:\/\//.test(url) || typeof secret !== "string")
        throw new AgentkitError("invalid_config", "approvalLinks needs a URL and a secret");
    if (secret.length < 16)
        throw new AgentkitError(
            "invalid_config",
            "approvalLinks needs a secret of 16 or more characters",
        );
}

/** The web chat channel. Its handler streams runs to the page, so `send` has nothing to post. */
export function web(): Channel<WebPlace> {
    return channel<WebPlace>({
        name: "web",
        capabilities: {
            format: "markdown",
            maxChars: 100_000,
            maxButtons: 10,
            layouts: false,
            edit: false,
            stream: false,
            receivesFiles: false,
            typing: false,
            optOut: false,
        },
        verify: () => true,
        async parse() {
            return [];
        },
        thread: (place) => place.thread,
        async send() {
            return { ids: [] };
        },
    });
}

const encode = (value: string) => Buffer.from(value).toString("base64url");
// The purpose is part of the MAC, so a token signed with the same secret for something else
// can't pass as a link.
const mac = (secret: string, payload: string) =>
    createHmac("sha256", secret)
        .update("agentkit-link:v1." + payload)
        .digest("base64url");
/** A link for one person to answer one wait, valid until `expires`. */
export function signLink(links: Links, wait: string, person: Actor, expires: string): string {
    const payload = encode(
        JSON.stringify({
            w: wait,
            s: person.workspace,
            u: person.user,
            e: Math.floor(Date.parse(expires) / 1000),
        }),
    );
    const url = new URL(links.url);
    url.hash = new URLSearchParams({
        wait,
        token: payload + "." + mac(links.secret, payload),
    }).toString();
    return url.toString();
}
/** The person a link's token speaks for, if it is genuine, unexpired and for this wait. */
export function readLink(links: Links, wait: string, token: unknown): Actor | undefined {
    if (typeof token !== "string") return undefined;
    const [payload = "", signature = ""] = token.split(".");
    const expected = Buffer.from(mac(links.secret, payload));
    const given = Buffer.from(signature);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
    let data: unknown;
    try {
        data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
        return undefined;
    }
    if (typeof data !== "object" || data === null) return undefined;
    const { w, s, u, e } = data as Record<string, unknown>;
    if (w !== wait || typeof s !== "string" || typeof u !== "string" || !s || !u) return undefined;
    if (typeof e !== "number" || e * 1000 < Date.now()) return undefined;
    return { workspace: s, user: u };
}
