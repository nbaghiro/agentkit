import { createHash } from "node:crypto";
import { catalog, checkRates, costOf, ratesAt, type Pricing } from "../models/catalog.ts";
import {
    EFFORTS,
    roundEffort,
    type Block,
    type Capabilities,
    type Effort,
    type Usage,
} from "../core/engine.ts";
import { AgentkitError, ModelError } from "../core/errors.ts";

// Shared by the adapters that speak HTTP with `fetch`. Not exported from the package.

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

// What an adapter prices with: rates passed to the factory, else the catalog's for the date of
// the call. `billed` providers report their own cost, which is used when present.
export function pricing(id: string, rates: Pricing | undefined, open = false) {
    const entry = catalog.get(id);
    if (rates) checkRates(id, rates);
    if (!rates && !entry && !open)
        throw new AgentkitError(
            "invalid_config",
            `${id} isn't in the model catalog: pass rates (dollars per million tokens)`,
        );
    return {
        entry,
        cost(usage: Usage): number {
            const r = rates ?? (entry ? ratesAt(entry) : undefined);
            return r ? costOf(usage, r) : 0;
        },
    };
}

// The effort to send: the request's, else the factory's, rounded to what the model takes.
export function effortFor(
    caps: Partial<Capabilities>,
    ...wanted: (Effort | undefined)[]
): Effort | undefined {
    const level = wanted.find((e) => e !== undefined);
    return level && roundEffort(caps.effort ?? EFFORTS, level);
}

// Thinking and signed calls are sent back only to the provider that made them.
export function own(block: Block, id: string): boolean {
    if (block.type === "thinking" || block.type === "redacted_thinking") return block.origin === id;
    if (block.type === "tool_use") return block.origin === id;
    return true;
}

// Maps a tool call id to one every provider accepts, the same way each time so a call and its
// result still pair up. Ids that already fit are kept.
export function toolId(id: string): string {
    if (/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return id;
    const hash = createHash("sha256").update(id).digest("hex").slice(0, 16);
    return (id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40) + "_" + hash).replace(/^_+/, "t");
}

export function parseArguments(text: string): unknown {
    if (!text.trim()) return {};
    try {
        return JSON.parse(text) as unknown;
    } catch {
        // The model wrote arguments that aren't JSON; the tool pipeline reports the issue.
        return text;
    }
}

export const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);

export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
export const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

// Server-sent events from a response body, one `{ event, data }` per message.
export async function* events(
    body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ event?: string; data: string }> {
    const decoder = new TextDecoder();
    let buffer = "";
    let event: string | undefined;
    let data: string[] = [];
    const lines = function* (final: boolean) {
        let at: number;
        while ((at = buffer.search(/\r?\n/)) >= 0) {
            const line = buffer.slice(0, at);
            buffer = buffer.slice(at + (buffer[at] === "\r" ? 2 : 1));
            yield line;
        }
        if (final && buffer) {
            const line = buffer;
            buffer = "";
            yield line;
        }
    };
    const handle = (line: string): { event?: string; data: string } | undefined => {
        if (line === "") {
            const message = data.length
                ? { ...(event ? { event } : {}), data: data.join("\n") }
                : undefined;
            event = undefined;
            data = [];
            return message;
        }
        if (line.startsWith(":")) return undefined;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "data") data.push(value);
        else if (field === "event") event = value;
        return undefined;
    };
    const reader = body.getReader();
    try {
        for (;;) {
            const { value, done } = await reader.read();
            buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
            for (const line of lines(done)) {
                const message = handle(line);
                if (message) yield message;
            }
            if (done) break;
        }
        const last = handle("");
        if (last) yield last;
    } finally {
        reader.releaseLock();
    }
}

// A stream read that fails partway (a reset socket, a body timeout, a proxy cutting the line)
// is a retryable ModelError, unless the caller aborted.
export async function* readEvents(
    id: string,
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
): AsyncGenerator<{ event?: string; data: string }> {
    try {
        yield* events(body);
    } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ModelError) throw error;
        throw new ModelError(id, `${id}'s stream was cut off`, { retryable: true, cause: error });
    }
}

// Parses each event's JSON; "[DONE]" ends the stream.
export async function* jsonEvents(
    id: string,
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
): AsyncGenerator<{ event?: string; data: Record<string, unknown> }> {
    for await (const message of readEvents(id, body, signal)) {
        if (message.data === "[DONE]") return;
        let data: unknown;
        try {
            data = JSON.parse(message.data);
        } catch (error) {
            throw new ModelError(id, `${id} sent an event that isn't JSON`, {
                retryable: true,
                cause: error,
            });
        }
        if (!isObject(data)) continue;
        yield { ...(message.event ? { event: message.event } : {}), data };
    }
}

type Classify = (detail: {
    status: number;
    type?: string | undefined;
    code?: string | undefined;
    message?: string | undefined;
}) => { code?: "context_window" | "model_refused"; retryable?: boolean } | undefined;

// What an error body says: OpenAI and xAI send { error: { type, code, message } }, Google
// { error: { code, status, message } }, and some servers a bare message.
function detailOf(text: string) {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return { message: text.trim() || undefined };
    }
    const first = Array.isArray(parsed) ? (parsed[0] as unknown) : parsed;
    const error = isObject(first) && isObject(first.error) ? first.error : first;
    if (!isObject(error)) return {};
    return {
        type: str(error.type) ?? str(error.status),
        code: str(error.code),
        message: str(error.message) ?? str(error.detail),
    };
}

// Retry-After as milliseconds, from seconds or an HTTP date.
export function retryAfterOf(value: string | null): number | undefined {
    if (!value) return undefined;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : undefined;
    const at = Date.parse(value);
    return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

const CONTEXT =
    /context[_ ]length|context window|maximum context|too many tokens|input token count|exceeds the (?:maximum|limit)|prompt is too long/i;

// Sends one streaming POST and turns every failure into a ModelError. Keys stay in headers and
// never appear in a message.
export async function post(
    id: string,
    fetcher: Fetch,
    url: string,
    headers: Record<string, string>,
    body: unknown,
    signal: AbortSignal,
    classify?: Classify,
): Promise<ReadableStream<Uint8Array>> {
    let response: Response;
    try {
        response = await fetcher(url, {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify(body),
            signal,
        });
    } catch (error) {
        signal.throwIfAborted();
        throw new ModelError(id, `${id} could not be reached`, { retryable: true, cause: error });
    }
    if (response.ok && response.body) return response.body;
    const text = await response.text().catch(() => "");
    const detail = { status: response.status, ...detailOf(text) };
    const special = classify?.(detail);
    const context =
        special?.code === "context_window" ||
        detail.code === "context_length_exceeded" ||
        (response.status === 400 && CONTEXT.test(detail.message ?? ""));
    const retryable =
        special?.retryable ??
        (!context &&
            detail.code !== "insufficient_quota" &&
            detail.type !== "insufficient_quota" &&
            (response.status === 408 ||
                response.status === 409 ||
                response.status === 429 ||
                response.status >= 500));
    const what = [response.status, detail.code ?? detail.type].filter(Boolean).join(" ");
    const after = retryable ? retryAfterOf(response.headers.get("retry-after")) : undefined;
    throw new ModelError(
        id,
        `${id} returned ${what}${detail.message ? ": " + detail.message.slice(0, 300) : ""}`,
        {
            status: response.status,
            retryable,
            ...(after === undefined ? {} : { retryAfter: after }),
            ...(context
                ? { code: "context_window" as const }
                : special?.code
                  ? { code: special.code }
                  : {}),
        },
    );
}

// A JSON Schema rewritten for strict structured output: every object closed and every property
// required. `strict` is false when the schema has optional properties, which strict mode can't
// express without letting the model answer null.
export function strictSchema(schema: Record<string, unknown>): {
    schema: Record<string, unknown>;
    strict: boolean;
} {
    let strict = true;
    const visit = (node: unknown): unknown => {
        if (Array.isArray(node)) return node.map(visit);
        if (!isObject(node)) return node;
        const out: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(node))
            out[key] =
                key === "properties" && isObject(value)
                    ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v)]))
                    : visit(value);
        if (node.type === "object" || isObject(node.properties)) {
            const keys = Object.keys(isObject(node.properties) ? node.properties : {});
            const required = Array.isArray(node.required) ? node.required : [];
            if (keys.some((k) => !required.includes(k))) strict = false;
            if (node.additionalProperties !== undefined && node.additionalProperties !== false)
                strict = false;
            out.additionalProperties = false;
        }
        return out;
    };
    const result = visit(schema);
    return { schema: isObject(result) ? result : schema, strict };
}

// A provider's text for an unknown finish, as a ModelError.
export function unknownStop(id: string, reason: unknown): ModelError {
    return new ModelError(id, `${id} stopped with "${String(reason)}"`);
}
