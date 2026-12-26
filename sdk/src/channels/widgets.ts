import { AgentkitError } from "../core/errors.ts";
import type { Action, Json } from "./channel.ts";

// A button: a link, or an action that comes back to the runtime. `each` repeats it for every
// entry of a list in the data, with the entry's fields in its templates.
export type Button = { label: string; each?: string } & (
    | { url: string; action?: undefined; value?: undefined }
    | { action: string; value?: string; url?: undefined }
);
// The layout catalog. Every string is a template: "{field}" or "{a.b}" takes a value from the
// widget's data, and "{{" and "}}" stand for braces.
export type Node =
    | { type: "text"; text: string }
    | { type: "fields"; fields: [label: string, value: string][] }
    // One line per entry of the list `each` names in the data.
    | { type: "list"; each: string; item: string }
    | { type: "image"; url: string; alt: string }
    | { type: "buttons"; buttons: Button[] };
export type Layout = { type: "card"; title?: string; body: Node[] };
// A layout filled with a widget's data, as a channel's `layout` draws it. Links and images keep
// only http and https addresses.
export type FilledCard = {
    title?: string;
    body: (
        | { type: "text"; text: string }
        | { type: "fields"; fields: { label: string; value: string }[] }
        | { type: "list"; items: string[] }
        | { type: "image"; url: string; alt: string }
        | {
              type: "buttons";
              buttons: ({ label: string; url: string } | { label: string; act: Action })[];
          }
    )[];
};
type Validation<T> = { value: T; issues?: undefined } | { issues: readonly unknown[] };
type DataSchema<D> = {
    "~standard": { validate(value: unknown): Validation<D> | Promise<Validation<D>> };
};
/**
 * Something a tool or agent shows people, drawn natively where a channel can and as text where it
 * can't. A widget with no `data` schema fits any data.
 */
export interface Widget<D = never> {
    // 1 to 64 letters, digits, "_" or "-".
    name: string;
    // Checks the data before it is shown.
    data?: DataSchema<D>;
    // Required: the widget as text, a template filled from the data, for channels with no
    // buttons or cards.
    text: string;
    layout?: Layout;
}
const NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const BUILT_IN = ["approval", "question", "connection", "choices", "settled"];
/** Defines a widget. Checks its name, text and layout, and returns it unchanged. */
export function widget<D = never>(definition: Widget<D>): Widget<D> {
    const fail = (why: string) =>
        new AgentkitError("invalid_config", `Widget ${JSON.stringify(definition?.name)} ${why}`);
    if (!definition || typeof definition.name !== "string" || !NAME.test(definition.name))
        throw fail("needs a name of 1 to 64 letters, digits, _ or -");
    if (BUILT_IN.includes(definition.name)) throw fail("has the name of a built-in widget");
    if (typeof definition.text !== "string" || !definition.text.trim())
        throw fail("needs a text template");
    if (definition.layout !== undefined) checkLayout(definition.layout, fail);
    return definition;
}
function checkLayout(layout: Layout, fail: (why: string) => AgentkitError) {
    if (!layout || layout.type !== "card" || !Array.isArray(layout.body))
        throw fail("has a layout that isn't a card with a body");
    for (const node of layout.body) {
        const ok =
            (node.type === "text" && typeof node.text === "string") ||
            (node.type === "fields" &&
                Array.isArray(node.fields) &&
                node.fields.every((f) => Array.isArray(f) && f.length === 2)) ||
            (node.type === "list" &&
                typeof node.each === "string" &&
                typeof node.item === "string") ||
            (node.type === "image" &&
                typeof node.url === "string" &&
                typeof node.alt === "string") ||
            (node.type === "buttons" &&
                Array.isArray(node.buttons) &&
                node.buttons.every(
                    (b) =>
                        typeof b.label === "string" &&
                        (typeof b.url === "string" || typeof b.action === "string"),
                ));
        if (!ok) throw fail(`has an invalid ${JSON.stringify(node?.type)} node`);
    }
}
/** A card from parts in the usual order. Each part is optional. */
export function card(parts: {
    title?: string;
    text?: string;
    image?: { url: string; alt: string };
    fields?: [string, string][];
    list?: { each: string; item: string };
    buttons?: Button[];
}): Layout {
    const body: Node[] = [];
    if (parts.text !== undefined) body.push({ type: "text", text: parts.text });
    if (parts.image) body.push({ type: "image", ...parts.image });
    if (parts.fields?.length) body.push({ type: "fields", fields: parts.fields });
    if (parts.list) body.push({ type: "list", ...parts.list });
    if (parts.buttons?.length) body.push({ type: "buttons", buttons: parts.buttons });
    return { type: "card", ...(parts.title === undefined ? {} : { title: parts.title }), body };
}

function at(data: Json, path: string): Json | undefined {
    let value: Json | undefined = data;
    for (const key of path.split(".")) {
        if (Array.isArray(value)) {
            const items: Json[] = value;
            const mapped = items
                .map((v) => at(v, key))
                .filter((v): v is Json => v !== undefined && v !== null);
            value = mapped;
            continue;
        }
        if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
        value = value[key];
    }
    return value;
}
function show(value: Json | undefined): string {
    if (value === undefined || value === null) return "";
    if (Array.isArray(value)) return value.map(show).filter(Boolean).join(", ");
    if (typeof value === "object") return JSON.stringify(value);
    return String(value);
}
/** Fills "{path}" from the data. Values pass through `escape`; the template itself doesn't. */
export function fill(template: string, data: Json, escape: (text: string) => string = (t) => t) {
    return template.replace(
        /\{\{|\}\}|\{([A-Za-z_][\w]*(?:\.[\w]+)*)\}/g,
        (match, path?: string) =>
            path === undefined ? (match[0] ?? "") : escape(show(at(data, path))),
    );
}
const listOf = (data: Json, path: string): Json[] => {
    const value = at(data, path);
    return Array.isArray(value) ? value : [];
};
// The actions a filled widget may carry: answers to its own wait, or its declared actions.
export function allowed(name: string, data: Json, layout: Layout | undefined): Action[] {
    const wait = waitOf(name, data);
    if (wait)
        return (["approve", "decline", "answer", "changes"] as const).map((verb) => ({
            wait,
            verb,
        }));
    const actions = new Set<string>();
    for (const node of layout?.body ?? [])
        if (node.type === "buttons")
            for (const b of node.buttons) if (b.action !== undefined) actions.add(b.action);
    return [...actions].map((action) => ({ widget: name, action }));
}
// A built-in wait widget's wait id.
function waitOf(name: string, data: Json) {
    if (!["approval", "question", "connection", "choices"].includes(name)) return undefined;
    const wait = at(data, "wait");
    return typeof wait === "string" ? wait : undefined;
}
// Whether `actions` stay within what the widget allows.
export function within(actions: Action[], permitted: Action[]) {
    return actions.every((a) =>
        permitted.some((p) =>
            "wait" in p
                ? "wait" in a && a.wait === p.wait && a.verb === p.verb
                : "widget" in a && a.widget === p.widget && a.action === p.action,
        ),
    );
}
/** The address if it is an http or https URL, so a link or image can't run script or reach elsewhere. */
export function safeUrl(url: string): string | undefined {
    if (!/^https?:\/\//i.test(url.trim())) return undefined;
    try {
        const parsed = new URL(url.trim());
        return parsed.protocol === "https:" || parsed.protocol === "http:"
            ? parsed.href
            : undefined;
    } catch {
        return undefined;
    }
}
// A URL template filled from data. A template that is one whole field takes the address from the
// data; otherwise each value is encoded, so it can't add a path, query or fragment of its own.
function fillUrl(template: string, data: Json) {
    const whole = /^\{[A-Za-z_]\w*(?:\.\w+)*\}$/.test(template.trim());
    return safeUrl(fill(template, data, whole ? (t) => t : encodeURIComponent));
}
/** Fills a layout with data, for a channel's `layout` to draw. */
export function fillLayout(
    name: string,
    layout: Layout,
    data: Json,
    escape: (text: string) => string,
): FilledCard {
    const wait = waitOf(name, data);
    const act = (action: string, value: string | undefined): Action =>
        wait
            ? action === "approve" || action === "decline" || action === "changes"
                ? { wait, verb: action }
                : { wait, verb: "answer", ...(value === undefined ? {} : { value }) }
            : { widget: name, action, ...(value === undefined ? {} : { value }) };
    type Drawn = { label: string; url: string } | { label: string; act: Action };
    const button = (b: Button, d: Json): Drawn[] => {
        if (b.url === undefined)
            return [
                {
                    label: fill(b.label, d),
                    act: act(b.action, b.value === undefined ? undefined : fill(b.value, d)),
                },
            ];
        const url = fillUrl(b.url, d);
        return url ? [{ label: fill(b.label, d), url }] : [];
    };
    const body = layout.body.flatMap((node): FilledCard["body"] => {
        switch (node.type) {
            case "text":
                return [{ type: "text", text: fill(node.text, data, escape) }];
            case "fields":
                return [
                    {
                        type: "fields",
                        fields: node.fields.map(([label, value]) => ({
                            label: fill(label, data, escape),
                            value: fill(value, data, escape),
                        })),
                    },
                ];
            case "list":
                return [
                    {
                        type: "list",
                        items: listOf(data, node.each).map((entry) =>
                            fill(node.item, entry, escape),
                        ),
                    },
                ];
            case "image": {
                const url = fillUrl(node.url, data);
                return url ? [{ type: "image", url, alt: fill(node.alt, data, escape) }] : [];
            }
            case "buttons":
                return [
                    {
                        type: "buttons",
                        buttons: node.buttons.flatMap((b) =>
                            b.each === undefined
                                ? button(b, data)
                                : listOf(data, b.each).flatMap((entry) => button(b, entry)),
                        ),
                    },
                ];
        }
    });
    return {
        ...(layout.title === undefined ? {} : { title: fill(layout.title, data, escape) }),
        body,
    };
}

// The widgets the runtime makes from waits, and `choices` for agents and tools. Their data is
// built by the runtime from the wait, never from model text, and their wording can be replaced
// with `renderers`.
export const BUILT_INS: Record<string, Widget<Json>> = {
    approval: {
        name: "approval",
        text: "{summary}\n\n{answer}",
        layout: card({
            title: "{title}",
            text: "{summary}",
            fields: [["Expires", "{expires}"]],
            buttons: [
                { label: "Approve", action: "approve" },
                { label: "Decline", action: "decline" },
            ],
        }),
    },
    question: {
        name: "question",
        text: "{question}",
        layout: card({ title: "{title}", text: "{question}" }),
    },
    connection: {
        name: "connection",
        text: "{summary}",
        layout: card({ title: "{title}", text: "{summary}" }),
    },
    choices: {
        name: "choices",
        text: "{prompt} ({options.label})",
        layout: card({
            text: "{prompt}",
            buttons: [{ each: "options", label: "{label}", action: "choose", value: "{value}" }],
        }),
    },
    settled: {
        name: "settled",
        text: "{outcome}",
        layout: card({ text: "{summary}", fields: [["Outcome", "{outcome}"]] }),
    },
};
