// Text conversions for channels: Markdown to Slack's mrkdwn or to plain text, Slack's markup back
// to plain text, SMS bubbles, and splitting at a platform's limit.

/** Escapes the three characters Slack reads as markup, so text can't mention or link. */
export function escapeSlack(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">" };
/** Slack's message text as the person typed it: mentions as @id, links as "label (url)". */
export function fromSlack(text: string): string {
    const replaced = text.replace(/<([^<>\n]+)>/g, (_match, inner: string) => {
        const [target = "", label] = inner.split("|", 2);
        if (target.startsWith("@") || target.startsWith("!"))
            return label ?? "@" + target.slice(1).replace(/^subteam\^/, "");
        if (target.startsWith("#")) return "#" + (label ?? target.slice(1));
        const address = target.replace(/^mailto:/, "");
        return !label || label === address ? address : `${label} (${address})`;
    });
    return replaced
        .replace(/&(?:amp|lt|gt);/g, (entity) => ENTITIES[entity] ?? entity)
        .replace(/[ \t]{2,}/g, " ")
        .trim();
}
// A Markdown link or image: [label](url), where the url may hold balanced parentheses.
const LINK = /!?\[([^\]]*)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g;
/**
 * Markdown as Slack's mrkdwn: bold, italic, strike, links and bullets. Special mentions such as
 * <!channel>, <!here> and <!subteam^...> are escaped, so model text can't notify a whole
 * channel; user and channel mentions and links already in Slack's form pass through. Links keep
 * only web and mailto addresses.
 */
export function toMrkdwn(input: string): string {
    const kept: string[] = [];
    const keep = (value: string) => `${kept.push(value) - 1}`;
    let text = input.replace(/\r\n?/g, "\n");
    text = text.replace(/```[^\n]*\n([\s\S]*?)```/g, (_match, code: string) =>
        keep("```\n" + escapeSlack(code) + "```"),
    );
    text = text.replace(/`([^`\n]+)`/g, (_match, code: string) =>
        keep("`" + escapeSlack(code) + "`"),
    );
    text = text.replace(LINK, (_match, label: string, url: string) => {
        if (!/^(?:https?:\/\/|mailto:)/i.test(url)) return keep(escapeSlack(label || url));
        return keep(
            label && label !== url
                ? `<${escapeSlack(url)}|${escapeSlack(label)}>`
                : `<${escapeSlack(url)}>`,
        );
    });
    text = text.replace(
        /<(?:[@#][A-Z0-9]+(?:\|[^<>\n]*)?|https?:\/\/[^<>\s|]+(?:\|[^<>\n]*)?)>/g,
        keep,
    );
    text = text.replace(/^( {0,3})>/gm, (_match, indent: string) => indent + keep(">"));
    text = escapeSlack(text);
    text = text.replace(/^ {0,3}#{1,6}[ \t]+(.*?)[ \t]*#*[ \t]*$/gm, (_match, title: string) =>
        keep("*" + title.replace(/\*\*|__/g, "") + "*"),
    );
    text = text.replace(/^(\s*)[-*+]\s+(?:\[[ xX]\]\s+)?/gm, "$1• ");
    text = text.replace(
        /(^|[^\w*])(\*\*|__)(?=\S)([^\n]*?\S)\2(?![\w*])/gm,
        (_match, before: string, _marker: string, body: string) =>
            before + keep("*") + body + keep("*"),
    );
    text = text.replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, "$1_$2_");
    text = text.replace(/~~(?=\S)([^\n]*?\S)~~/g, "~$1~");
    text = text.replace(/\n{3,}/g, "\n\n");
    for (let pass = 0; pass < 3 && text.includes(""); pass++)
        text = text.replace(/(\d+)/g, (match, i: string) => kept[Number(i)] ?? match);
    // Nothing above makes a special mention; this catches any that got through.
    return text.replace(/<!(?!date\^)/g, "&lt;!").trim();
}

const URL = /https?:\/\/[^\s<>–—]*[^\s<>*.,;:!?)~'"–—]/g;
const TABLE_DIVIDER = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
// Table rows become lines with their cells joined by commas; the divider row goes.
function plainTables(text: string): string {
    return text
        .split("\n")
        .flatMap((line) => {
            if (TABLE_DIVIDER.test(line) && line.includes("|")) return [];
            if (!TABLE_ROW.test(line)) return [line];
            const cells = line
                .trim()
                .replace(/^\||\|$/g, "")
                .split("|")
                .map((cell) => cell.trim())
                .filter(Boolean);
            return [cells.join(", ")];
        })
        .join("\n");
}
/**
 * Markdown as plain text for a phone: markers go, links become "label: url", and URLs and code
 * are kept exactly as written.
 */
export function toPlain(input: string): string {
    const kept: string[] = [];
    const keep = (value: string) => `${kept.push(value) - 1}`;
    let text = input.replace(/\r\n?/g, "\n");
    text = text.replace(/```[^\n]*\n([\s\S]*?)```/g, (_match, code: string) => keep(code));
    text = text.replace(/`([^`\n]+)`/g, (_match, code: string) => keep(code));
    text = text.replace(LINK, (_match, label: string, url: string) =>
        label && label !== url ? `${label}: ${keep(url)}` : keep(url),
    );
    text = text.replace(URL, keep);
    text = text.replace(/^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/gm, "$1");
    text = text.replace(/^ {0,3}>\s?/gm, "");
    text = plainTables(text);
    text = text.replace(/^ {0,3}([-*_])(\s*\1){2,}\s*$/gm, "");
    text = text.replace(/^(\s*)[-*+]\s+(?:\[[ xX]\]\s+)?/gm, "$1");
    text = text.replace(/(^|[^\w*])(\*\*|__)(?=\S)([^\n]*?\S)\2(?![\w*])/gm, "$1$3");
    text = text.replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, "$1$2");
    text = text.replace(/(^|[^\w/])_(?=\S)([^_\n]*?\S)_(?!\w)/g, "$1$2");
    text = text.replace(/~~(?=\S)([^\n]*?\S)~~/g, "$1");
    text = text.replace(/[ \t]+$/gm, "");
    text = text.replace(/\n{3,}/g, "\n\n");
    text = text.replace(/(\d+)/g, (match, i: string) => kept[Number(i)] ?? match);
    return text.trim();
}

type Piece = { text: string; separator: string };
function pack(pieces: Piece[], max: number): string[] {
    const packed: string[] = [];
    for (const { text, separator } of pieces) {
        const last = packed.at(-1);
        if (last !== undefined && last.length + separator.length + text.length <= max)
            packed[packed.length - 1] = last + separator + text;
        else packed.push(text);
    }
    return packed;
}
function pieces(line: string, separator: string, max: number): Piece[] {
    if (line.length <= max) return [{ text: line, separator }];
    return line.split(/(?<=[.!?])\s+(?=\S)/).flatMap((sentence, i) => {
        const joined = i === 0 ? separator : " ";
        if (sentence.length <= max) return [{ text: sentence, separator: joined }];
        // A word longer than the limit, such as a URL, is kept whole.
        return sentence
            .split(/\s+/)
            .filter(Boolean)
            .map((word, j) => ({ text: word, separator: j === 0 ? joined : " " }));
    });
}
/**
 * Plain text as the bubbles a person would send: one per paragraph, long ones broken at line
 * breaks and then sentence ends, and short ones packed together past `count`. `count` isn't a
 * limit: no text is dropped, so a long reply takes more bubbles. A URL is never cut.
 */
export function bubbles(text: string, { max = 320, count = 4 } = {}): string[] {
    const split = text
        .split(/\n\s*\n/)
        .map((p) => p.trim())
        .filter(Boolean)
        .flatMap((p) =>
            p.length <= max
                ? [p]
                : pack(
                      p
                          .split("\n")
                          .map((l) => l.trimEnd())
                          .filter(Boolean)
                          .flatMap((l) => pieces(l, "\n", max)),
                      max,
                  ),
        );
    if (split.length <= count) return split;
    return pack(
        split.map((b) => ({ text: b, separator: "\n\n" })),
        max,
    );
}
/**
 * Splits text at a platform's limit, at paragraph, line or word breaks where it can, and never
 * inside a character such as an emoji.
 */
export function splitText(text: string, max: number): string[] {
    const out: string[] = [];
    let rest = text;
    while (rest.length > max) {
        const window = rest.slice(0, max);
        const at = Math.max(
            window.lastIndexOf("\n\n"),
            window.lastIndexOf("\n"),
            window.lastIndexOf(" "),
        );
        let cut = at > max / 2 ? at : max;
        const before = rest.charCodeAt(cut - 1);
        if (cut === max && before >= 0xd800 && before <= 0xdbff) cut--;
        out.push(rest.slice(0, cut).trimEnd());
        rest = rest.slice(cut).trimStart();
    }
    if (rest) out.push(rest);
    return out;
}
