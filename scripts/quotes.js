import estree from "prettier/plugins/estree";

const printer = estree.printers.estree;

// Prettier otherwise switches to single quotes to avoid escaping embedded double quotes.
export const printers = {
    estree: {
        ...printer,
        print(path, options, print, args) {
            const doc = printer.print(path, options, print, args);
            const { node } = path;
            if (
                node.type === "Literal" &&
                typeof node.value === "string" &&
                Array.isArray(doc) &&
                doc.length === 1 &&
                typeof doc[0] === "string" &&
                doc[0].startsWith("'")
            ) {
                return JSON.stringify(node.value);
            }
            return doc;
        },
    },
};
