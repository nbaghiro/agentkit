import { describe, expect, it } from "vitest";
import { parseInline, parseRichText } from "../../../sdk/src/react/text.ts";

describe("rich text", () => {
    it("keeps links to http and https only, and leaves trailing punctuation out", () => {
        expect(parseInline("See https://example.com/a). Or [x](https://ok.dev) now")).toEqual([
            { type: "text", text: "See " },
            { type: "link", text: "https://example.com/a", href: "https://example.com/a" },
            { type: "text", text: "). Or " },
            { type: "link", text: "x", href: "https://ok.dev/" },
            { type: "text", text: " now" },
        ]);
        expect(parseInline("http://[::1")).toEqual([{ type: "text", text: "http://[::1" }]);
        expect(parseInline("[odd](http://[x)")).toEqual([
            { type: "text", text: "[odd](http://[x)" },
        ]);
    });

    it("splits paragraphs and lists", () => {
        expect(parseRichText("a\r\nb\n\n* one\n2) two\n3. three")).toEqual([
            { type: "paragraph", inlines: [{ type: "text", text: "a\nb" }] },
            { type: "list", ordered: false, items: [[{ type: "text", text: "one" }]] },
            {
                type: "list",
                ordered: true,
                items: [[{ type: "text", text: "two" }], [{ type: "text", text: "three" }]],
            },
        ]);
    });
});
