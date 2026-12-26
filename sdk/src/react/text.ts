export type Inline =
    | { type: "text"; text: string }
    | { type: "bold"; text: string }
    | { type: "code"; text: string }
    | { type: "link"; text: string; href: string };

export type Block =
    | { type: "paragraph"; inlines: Inline[] }
    | { type: "list"; ordered: boolean; items: Inline[][] };

const INLINE =
    /\*\*([^*\n]+)\*\*|`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"']+)/g;
const BULLET = /^\s*[-*•]\s+(.*)$/;
const NUMBERED = /^\s*\d{1,3}[.)]\s+(.*)$/;

export function safeHref(candidate: string): string | null {
    try {
        const url = new URL(candidate);
        return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
    } catch {
        return null;
    }
}

/** Bold, code and links in one line. Anything else stays as the text it was. */
export function parseInline(source: string): Inline[] {
    const out: Inline[] = [];
    const text = (value: string): void => {
        if (value === "") {
            return;
        }
        const last = out.at(-1);
        if (last?.type === "text") {
            last.text += value;
        } else {
            out.push({ type: "text", text: value });
        }
    };
    let cursor = 0;
    for (const match of source.matchAll(INLINE)) {
        text(source.slice(cursor, match.index));
        cursor = match.index + match[0].length;
        const [whole, bold, code, label, target, bare] = match;
        if (bold !== undefined) {
            out.push({ type: "bold", text: bold });
        } else if (code !== undefined) {
            out.push({ type: "code", text: code });
        } else if (label !== undefined && target !== undefined) {
            const href = safeHref(target);
            if (href === null) {
                text(whole);
            } else {
                out.push({ type: "link", text: label, href });
            }
        } else if (bare !== undefined) {
            // A full stop or bracket after a link belongs to the sentence around it.
            const trimmed = bare.replace(/[.,;:!?)\]]+$/, "");
            const href = safeHref(trimmed);
            if (href === null) {
                text(whole);
            } else {
                out.push({ type: "link", text: trimmed, href });
                text(bare.slice(trimmed.length));
            }
        }
    }
    text(source.slice(cursor));
    return out;
}

/**
 * The small part of Markdown an agent's reply uses: paragraphs, bulleted and numbered lists,
 * bold, code and links. The result is data, so nothing in a reply is ever read as HTML.
 */
export function parseRichText(source: string): Block[] {
    const blocks: Block[] = [];
    let paragraph: string[] = [];
    const flush = (): void => {
        if (paragraph.length > 0) {
            blocks.push({ type: "paragraph", inlines: parseInline(paragraph.join("\n")) });
            paragraph = [];
        }
    };
    for (const line of source.replace(/\r\n?/g, "\n").split("\n")) {
        const bullet = BULLET.exec(line);
        const numbered = bullet === null ? NUMBERED.exec(line) : null;
        const item = bullet ?? numbered;
        if (item !== null) {
            flush();
            const ordered = numbered !== null;
            const last = blocks.at(-1);
            const inlines = parseInline(item[1] ?? "");
            if (last?.type === "list" && last.ordered === ordered) {
                last.items.push(inlines);
            } else {
                blocks.push({ type: "list", ordered, items: [inlines] });
            }
        } else if (line.trim() === "") {
            flush();
        } else {
            paragraph.push(line.trimEnd());
        }
    }
    flush();
    return blocks;
}
