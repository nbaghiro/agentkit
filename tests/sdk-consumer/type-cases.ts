import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * Calls the SDK's types must reject. Each case compiles on its own after a shared preamble, and
 * has to fail with exactly the listed diagnostic on its own line. The control compiles the
 * preamble with valid calls and must have no diagnostics at all, so a broken import or a missing
 * package can't pass for an expected error.
 */
const PREAMBLE = `import { agent, createRuntime, parseDuration, workflow } from "@agentkit/sdk";
import type { Delivery, ModelProvider, Scope } from "@agentkit/sdk";
import { scriptedModel } from "@agentkit/sdk/testing";
import { openai } from "@agentkit/sdk/openai";
import { google } from "@agentkit/sdk/google";
import { xai } from "@agentkit/sdk/xai";
import { openrouter } from "@agentkit/sdk/openrouter";
import { ollama } from "@agentkit/sdk/ollama";
import { openaiCompatible } from "@agentkit/sdk/compatible";
import { carrierKeywords, channel, handler, linq, optedOut, placeOf, slack, web } from "@agentkit/sdk/channels";
import type { SlackPlace } from "@agentkit/sdk/channels";
import { card, tool, widget } from "@agentkit/sdk";
const plain = widget({ name: "plain", text: "Done." });
interface Row {
    id: number;
    at: Date;
}
const helper = agent({ name: "helper", instructions: "Be brief.", model: scriptedModel([]) });
const scope = { workspace: "example", user: "maya" };
const shared = createRuntime({ agents: [helper] });
const fixed = createRuntime({ agents: [helper], scope });
const planner = agent({
    name: "planner",
    instructions: "Plan.",
    model: scriptedModel([]),
    output: {
        "~standard": {
            validate: (value: unknown) => ({ value: value as { steps: string[] } }),
            jsonSchema: { input: () => ({ type: "object" }) },
        },
    },
});
const dated = <T>(read: (step: { at: string }) => T) =>
    workflow({
        name: "dated",
        input: { "~standard": { validate: (value: unknown) => ({ value: value as string }) } },
        async run(ctx) {
            return read(await ctx.step("now", async () => ({ at: new Date() })));
        },
    });
`;

export interface TypeCase {
    name: string;
    code: string;
    /** The TypeScript diagnostic code, or null for the control. */
    error: number | null;
}

export const TYPE_CASES: TypeCase[] = [
    {
        name: "valid calls",
        code: `shared.for(scope).run(helper, "Hi");
fixed.run(helper, "Hi");
shared.workspace("example").memory.list();
fixed.run(planner, "Plan").result.then((r): string[] | undefined => r.output?.steps);
fixed.run(helper, "Hi").result.then((r) => (r.status === "failed" ? r.code.length : r.text));
const off = fixed.on("text", (e) => e.delta.trim());
off();
const either = (s: Scope) =>
    s.user ? shared.for({ workspace: s.workspace, user: s.user }) : shared.workspace(s.workspace);
either(scope);
const loaded = createRuntime({
    async loadAgent(name, s) {
        return s.user ? agent({ name, instructions: "Hi.", model: scriptedModel([]) }) : undefined;
    },
    async deliver(item: Delivery) {
        if (item.type === "reply") item.result.status.trim();
        else if (item.type === "wait") item.wait.kind.trim();
        else if (item.type === "settled") item.status.trim();
        else if (item.type === "widget") item.name.trim();
        else item.text.trim();
    },
    policy: () => ({ waitsExpire: "2h", grantsExpire: "30d" }),
});
loaded.for(scope).run("stored-agent", "Hi");
parseDuration("15m");
dated((at) => at.at.trim());
const roles = createRuntime({
    models: {
        smart: "openai:gpt-6.1-terra",
        fast: openai("gpt-6-luna", { effort: "low", body: { safety_identifier: "u1" } }),
        local: ollama("llama3.3:70b"),
        routed: openrouter("anthropic/claude-sonnet-5-6"),
        grok: xai("grok-4.3"),
        gemini: google("gemini-4-neon", { thinking: "summarized" }),
        own: openaiCompatible("m", { name: "local", baseURL: "http://127.0.0.1:8000/v1", rates: { input: 0, output: 0 } }),
    },
    modelKeys: (provider, s) => (provider === "openai" ? s.workspace : s.workspace === "byok" ? null : undefined),
});
roles.workspace("example").models.list({ capability: "tools" }).then((m) => m[0]?.available);
agent({ name: "mixed", instructions: "Hi.", model: ["smart", "google:gemini-4-neon"] });
const order = widget({ name: "order", text: "Order {id}", layout: card({ title: "Order {id}" }) });
const slackChannel = slack({ token: "x", secret: "s" });
const withChannels = createRuntime({ agents: [helper], channels: [slackChannel, linq({ token: "t", secret: "s", batch: "3s" }), web()], widgets: [order], approvalLinks: { url: "https://app.example/approve", secret: "a-long-enough-secret" }, beforeSend: async (m, _s, place) => (m.kind === "notice" || (m.channel === "linq" && place.chat) ? "send" : "drop") });
handler(withChannels, "slack", { agent: helper, identify: async (s) => (s.team && s.request.url ? scope : null), replies: { needsButton: "Use the app." } });
createRuntime({ async deliver(item: Delivery) { const p: SlackPlace | undefined = placeOf(slackChannel, item); p?.conversation.trim(); } });
const shown = agent({ name: "shown", instructions: "Plan.", model: scriptedModel([]), output: planner.output!, show: plain });
fixed.run(shown, "Plan").result.then((r): string[] | undefined => r.output?.steps);
tool({ name: "rows", description: "Rows", input: planner.output!, run: async (): Promise<Row> => ({ id: 1, at: new Date() }), show: plain });
handler(withChannels, "web", { agent: "helper", identify: async (r) => (r.headers.get("x") ? scope : null), threads: "own" });
withChannels.for(scope).run(helper, { text: "Look", files: [{ name: "a.png", mime: "image/png", url: "https://x/a.png" }] });
channel({ name: "pager", capabilities: { format: "plain", maxChars: 160, maxButtons: 0, layouts: false, edit: false, stream: false, receivesFiles: false, typing: false, optOut: true }, keywords: { ...carrierKeywords, stop: [...carrierKeywords.stop, "arret"] }, verify: async () => true, parse: async () => [], thread: (p: { to: string }) => p.to, send: async () => ({ ids: [] }) });
optedOut(withChannels, scope, "linq").then((out): boolean => out);`,
        error: null,
    },
    {
        name: "a widget with no text form",
        code: `widget({ name: "order", layout: card({ title: "Order" }) });`,
        error: 2345,
    },
    {
        name: "a channel's handler identifying from the request",
        code: `handler(shared, "slack", { agent: helper, identify: async (r: Request) => (r.url ? scope : null) });`,
        error: 2322,
    },
    {
        name: "a channel that doesn't say whether people can opt out",
        code: `channel({ name: "pager", capabilities: { format: "plain", maxChars: 160, maxButtons: 0, layouts: false, edit: false, stream: false, receivesFiles: false, typing: false }, verify: async () => true, parse: async () => [], thread: () => "t", send: async () => ({ ids: [] }) });`,
        error: 2741,
    },
    {
        name: "the web handler given a webhook channel's replies",
        code: `handler(shared, "web", { agent: helper, identify: async () => scope, replies: { help: "Hi" } });`,
        error: 2322,
    },
    {
        name: "a shown agent's output read as the widget's data instead of the schema's",
        code: `fixed.run(agent({ name: "s", instructions: "x", model: scriptedModel([]), output: planner.output!, show: plain }), "x").result.then((r): number | undefined => r.output?.steps);`,
        error: 2322,
    },
    {
        name: "an opt-out check that doesn't name its channel",
        code: `optedOut(shared, scope);`,
        error: 2554,
    },
    {
        name: "a duration the runtime can't read",
        code: `createRuntime({ policy: () => ({ waitsExpire: "5 minutes" }) });`,
        error: 2769,
    },
    {
        name: "a field of another event type",
        code: `fixed.on("text", (e) => e.result);`,
        error: 2339,
    },
    {
        name: "typed output read as the wrong type",
        code: `fixed.run(planner, "Plan").result.then((r): number | undefined => r.output?.steps);`,
        error: 2322,
    },
    {
        name: "a workflow step's Date read back as a Date, though it is stored as a string",
        code: `dated((at) => at.at.getTime());`,
        error: 2339,
    },
    {
        name: "a startup scope without a user",
        code: `createRuntime({ agents: [helper], scope: { workspace: "example" } });`,
        error: 2769,
    },
    {
        name: "a request scope without a workspace",
        code: `shared.for({ user: "maya" });`,
        error: 2345,
    },
    {
        name: "a run on a runtime with no scope bound",
        code: `shared.run(helper, "Hi");`,
        error: 2339,
    },
    {
        name: "rebinding a scoped client",
        code: `fixed.for(scope);`,
        error: 2339,
    },
    {
        name: "a run from a workspace client",
        code: `shared.workspace("example").run(helper, "Hi");`,
        error: 2551,
    },
    {
        name: "a misspelled provider body field",
        code: `openai("gpt-6-luna", { body: { safety_identifer: "u1" } });`,
        error: 2561,
    },
    {
        name: "a custom provider that still prices with price() instead of done.cost",
        code: `const custom: ModelProvider = { id: "x", price: () => 0, async *stream() {} };`,
        error: 2353,
    },
    {
        name: "a person's client without a user",
        code: `shared.for({ workspace: "example" });`,
        error: 2345,
    },
];

export interface TypeCaseResult {
    name: string;
    expected: string;
    actual: string[];
}

/**
 * Compiles every case as a virtual file in `dir`, so `@agentkit/sdk` resolves the way a project
 * in that folder would see it. Returns the cases whose diagnostics don't match.
 */
export function checkTypeCases(dir: string, resolution: "bundler" | "nodenext"): TypeCaseResult[] {
    const options: ts.CompilerOptions = {
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        target: ts.ScriptTarget.ES2023,
        lib: ["lib.es2023.d.ts"],
        types: ["node"],
        ...(resolution === "bundler"
            ? {
                  module: ts.ModuleKind.ESNext,
                  moduleResolution: ts.ModuleResolutionKind.Bundler,
                  allowImportingTsExtensions: true,
                  customConditions: ["agentkit-source"],
              }
            : {
                  module: ts.ModuleKind.NodeNext,
                  moduleResolution: ts.ModuleResolutionKind.NodeNext,
              }),
    };
    const preambleLines = PREAMBLE.split("\n").length - 1;
    const files = new Map(
        TYPE_CASES.map((c, i) => [path.join(dir, `type-case-${i}.ts`), PREAMBLE + c.code + "\n"]),
    );
    const host = ts.createCompilerHost(options);
    const { fileExists, readFile, getSourceFile } = host;
    host.fileExists = (name) => files.has(name) || fileExists.call(host, name);
    host.readFile = (name) => files.get(name) ?? readFile.call(host, name);
    host.getSourceFile = (name, language, ...rest) => {
        const text = files.get(name);
        return text === undefined
            ? getSourceFile.call(host, name, language, ...rest)
            : ts.createSourceFile(name, text, language);
    };
    const program = ts.createProgram([...files.keys()], options, host);
    const failures: TypeCaseResult[] = [];
    [...files.keys()].forEach((file, i) => {
        const c = TYPE_CASES[i];
        const source = program.getSourceFile(file);
        if (!c || !source) {
            throw new Error(`Missing type case ${i}`);
        }
        const actual = ts.getPreEmitDiagnostics(program, source).map((d) => {
            const line =
                d.file && d.start !== undefined
                    ? d.file.getLineAndCharacterOfPosition(d.start).line
                    : -1;
            return `TS${d.code} at line ${line - preambleLines + 1}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`;
        });
        const expected = c.error === null ? "no diagnostics" : `TS${c.error} at line 1`;
        const matches =
            c.error === null
                ? actual.length === 0
                : actual.length === 1 && actual[0]?.startsWith(expected + ":") === true;
        if (!matches) {
            failures.push({ name: c.name, expected, actual });
        }
    });
    return failures;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const dir = process.argv[2];
    if (!dir) {
        throw new Error("Pass the folder of the project that installed @agentkit/sdk");
    }
    const failures = checkTypeCases(path.resolve(dir), "nodenext");
    if (failures.length > 0) {
        throw new Error("SDK type cases failed:\n" + JSON.stringify(failures, null, 2));
    }
    process.stdout.write(`${TYPE_CASES.length} SDK type cases matched\n`);
}
