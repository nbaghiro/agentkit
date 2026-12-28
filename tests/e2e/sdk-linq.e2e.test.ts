import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { agent, createRuntime, tool, type Runtime, type Tool } from "@agentkit/sdk";
import { handler, linq, optedOut, type Receipt } from "@agentkit/sdk/channels";
import { postgres } from "@agentkit/sdk/postgres";
import { scriptedModel, toolCall, type Script } from "@agentkit/sdk/testing";
import { FakeLinqServer } from "../support/linq-server.ts";
import { serveApp } from "../support/sdk-channels.ts";

const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
const schema = "sdk_" + randomUUID().replaceAll("-", "");
const store = postgres({ pool, schema });
const MAYA = "+15550100100";
const maya = { workspace: "north", user: "maya" };
let fake: FakeLinqServer;
let app: Awaited<ReturnType<typeof serveApp>>;
let runtime: Runtime | undefined;

beforeAll(async () => {
    await store.migrate();
    app = await serveApp();
    fake = await FakeLinqServer.start({ webhookUrl: app.url + "/linq" });
});
afterAll(async () => {
    await runtime?.close();
    await fake.close();
    await app.close();
    await store.close();
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
});
beforeEach(() => fake.reset());
afterEach(async () => {
    await runtime?.close();
    runtime = undefined;
});

const acting = (effect: "write" | "pay", ran: string[]) =>
    tool({
        name: effect === "pay" ? "pay_invoice" : "post_update",
        description: "Act once the person says yes",
        effect,
        input: z.object({ body: z.string() }),
        async run({ body }) {
            ran.push(body);
            return { done: true };
        },
    });
function boot(
    script: Script[],
    options: { tools?: Tool[]; batch?: "1s"; receipts?: Receipt[]; images?: boolean } = {},
) {
    const model = scriptedModel(script, undefined, {
        ...(options.images ? { capabilities: { input: ["text", "image"] } } : {}),
    });
    const helper = agent({
        name: "helper",
        instructions: "Help by text.",
        model,
        tools: options.tools ?? [],
    });
    runtime = createRuntime({
        agents: [helper],
        store,
        channels: [
            linq({
                token: fake.apiKey,
                secret: fake.webhookSecret,
                url: fake.baseUrl,
                ...(options.batch ? { batch: options.batch } : {}),
            }),
        ],
        approvalLinks: { url: app.url + "/approve", secret: "a-link-secret-of-length" },
    });
    app.mount(
        "/linq",
        handler(runtime, "linq", {
            agent: helper,
            identify: async ({ sender }) => (sender === MAYA ? maya : null),
            ...(options.receipts
                ? {
                      async receipt(r) {
                          options.receipts?.push(r);
                      },
                  }
                : {}),
        }),
    );
    app.mount("/web", handler(runtime, "web", { agent: helper, identify: async () => null }));
    return { model, runtime };
}
const texts = () => fake.sendsTo(MAYA).map((s) => s.text);
const sent = (text: string) => expect.poll(texts, { timeout: 5000 }).toContain(text);
const chat = () => fake.chatFor(MAYA).id;
// Attempts of each delivery still in the outbox, due or not.
const pending = async () =>
    (
        await pool.query<{ attempts: number }>(
            `SELECT attempts FROM "${schema}".sdk_outbox WHERE NOT dead`,
        )
    ).rows.map((r) => r.attempts);

it("starts a run from a text, shows typing and splits the reply into bubbles", async () => {
    const { model } = boot(["Order 42 shipped.\n\nIt arrives on Friday."]);
    const { status } = await fake.inbound(MAYA, "where is order 42?");
    expect(status).toBe(200);
    await sent("It arrives on Friday.");
    const sends = fake.sendsTo(MAYA);
    expect(sends.map((s) => s.text)).toEqual(["Order 42 shipped.", "It arrives on Friday."]);
    const [first, second] = sends.map((s) => s.idempotencyKey ?? "");
    expect(first).toMatch(/:0$/);
    expect(second).toBe(first!.replace(/:0$/, ":1"));
    expect(sends.every((s) => !s.overrideOptOut)).toBe(true);
    await expect.poll(() => fake.typing.map((t) => t.action)).toEqual(["start", "stop"]);
    expect(fake.typing.every((t) => t.chatId === chat())).toBe(true);
    expect(
        fake.calls
            .filter((c) => c.path.startsWith("/chats/"))
            .map((c) => c.method + " " + c.path.split("/").at(-1)),
    ).toEqual(["POST typing", "POST messages", "POST messages", "DELETE typing"]);
    expect(model.requests[0]?.messages.at(-1)?.content).toEqual([
        { type: "text", text: "where is order 42?" },
    ]);
});

it("approves a write with a typed YES", async () => {
    const ran: string[] = [];
    boot([[toolCall("post_update", { body: "Shipped" })], "Posted."], {
        tools: [acting("write", ran)],
    });
    await fake.inbound(MAYA, "post that it shipped");
    await expect.poll(texts).toContainEqual(expect.stringContaining("Reply YES to approve"));
    expect(texts()[0]).toContain("helper wants to use post_update.");
    await fake.inbound(MAYA, "Yes!");
    await sent("Posted.");
    expect(ran).toEqual(["Shipped"]);
});

it("refuses YES for a pay approval with the link, which then approves it", async () => {
    const ran: string[] = [];
    boot([[toolCall("pay_invoice", { body: "INV-7" })], "Paid."], {
        tools: [acting("pay", ran)],
    });
    await fake.inbound(MAYA, "pay INV-7");
    await expect.poll(texts).toContainEqual(expect.stringContaining("Approve or decline here:"));
    const link = new URL(/https?:\/\/\S+/.exec(texts().join("\n"))![0]);
    expect(link.origin + link.pathname).toBe(app.url + "/approve");
    // The token is in the fragment, which a browser never sends to a server.
    expect(link.search).toBe("");
    const fragment = new URLSearchParams(link.hash.slice(1));
    await fake.inbound(MAYA, "YES");
    await sent(
        "This request can't be approved by text. Use the link in it, or answer it in the app.",
    );
    expect(ran).toEqual([]);
    const wait = fragment.get("wait")!;
    const token = fragment.get("token")!;
    const forged = await fetch(app.url + "/web/waits/" + wait, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ verb: "approve", token: token + "x" }),
    });
    expect(forged.status).toBe(401);
    // The page reads the wait with the token in a header.
    const shown = await fetch(app.url + "/web/waits/" + wait, {
        headers: { "agentkit-link": token },
    });
    expect(await shown.json()).toMatchObject({ name: "approval", data: { tool: "pay_invoice" } });
    const answered = await fetch(app.url + "/web/waits/" + wait, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ verb: "approve", token }),
    });
    expect(answered.status).toBe(200);
    await sent("Paid.");
    expect(ran).toEqual(["INV-7"]);
});

it("stops every send after STOP until START, and answers HELP either way", async () => {
    const { model, runtime } = boot(["Reminder: pay rent.", "Back again."]);
    await fake.inbound(MAYA, "STOP");
    await sent("You won't get more messages. Reply START to start again.");
    expect(fake.sendsTo(MAYA)[0]?.overrideOptOut).toBe(true);
    expect(await optedOut(runtime, maya, "linq")).toBe(true);
    await fake.inbound(MAYA, "are you there?");
    await fake.inbound(MAYA, "HELP");
    await sent("Reply STOP to stop messages, START to start them again.");
    // A run the app starts in the thread still can't reach the person.
    const reminder = runtime.for(maya).run("helper", "remind about rent", {
        thread: "linq:" + chat(),
    });
    expect((await reminder.result).text).toBe("Reminder: pay rent.");
    await expect.poll(async () => store.outbox({ run: reminder.id })).toEqual([]);
    expect(texts()).not.toContain("Reminder: pay rent.");
    expect(model.requests).toHaveLength(1);
    await fake.inbound(MAYA, "START");
    await sent("Messages are back on. Reply STOP to stop them.");
    expect(await optedOut(runtime, maya, "linq")).toBe(false);
    await fake.inbound(MAYA, "hello again");
    await sent("Back again.");
    expect(texts()).toEqual([
        "You won't get more messages. Reply START to start again.",
        "Reply STOP to stop messages, START to start them again.",
        "Messages are back on. Reply STOP to stop them.",
        "Back again.",
    ]);
});

it("batches quick texts into one run when batching is on", async () => {
    const { model } = boot(["Got all three."], { batch: "1s" });
    for (const text of ["one", "two", "three"]) await fake.inbound(MAYA, text);
    expect(model.requests).toHaveLength(0);
    await sent("Got all three.");
    expect(texts()).toEqual(["Got all three."]);
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]?.messages.at(-1)?.content).toEqual([
        { type: "text", text: "one\ntwo\nthree" },
    ]);
});

it("passes a photo to the model as a file block, through a fresh link once the first expires", async () => {
    const { model } = boot(["A receipt."], { images: true });
    const event = fake.inboundEvent(MAYA, "what is this?", {
        attachments: [{ content: "png bytes", mimeType: "image/png", filename: "r.png" }],
    });
    fake.expireAttachmentLinks();
    expect((await fake.post(event)).status).toBe(200);
    await sent("A receipt.");
    const blocks = model.requests[0]?.messages.at(-1)?.content ?? [];
    expect(blocks).toContainEqual(
        expect.objectContaining({
            type: "file",
            name: "r.png",
            mime: "image/png",
            data: Buffer.from("png bytes").toString("base64"),
        }),
    );
    expect(fake.calls.map((c) => c.method + " " + c.path)).toContainEqual(
        expect.stringMatching(/^GET \/attachments\//),
    );
});

it("passes delivery, read and failure reports to the receipt hook with the send's key", async () => {
    const receipts: Receipt[] = [];
    boot(["Sent you a note."], { receipts });
    await fake.inbound(MAYA, "note please");
    await sent("Sent you a note.");
    const [send] = fake.sendsTo(MAYA);
    expect((await fake.deliver(send!.id)).status).toBe(200);
    await fake.read(send!.id);
    await fake.fail(send!.id, "Carrier rejected");
    const key = send!.idempotencyKey!.replace(/:0$/, "");
    expect(receipts).toEqual([
        { channel: "linq", message: send!.id, status: "delivered", key },
        { channel: "linq", message: send!.id, status: "read", key },
        { channel: "linq", message: send!.id, status: "failed", reason: "Carrier rejected" },
    ]);
});

it("uses the idempotency key so a retried send isn't sent twice", async () => {
    boot(["Only once."]);
    // Linq takes the message, but the answer is lost.
    fake.loseNextResponses({ status: 502 });
    await fake.inbound(MAYA, "say it once");
    await expect.poll(pending).toEqual([1]);
    expect(texts()).toEqual(["Only once."]);
    await pool.query(`UPDATE "${schema}".sdk_outbox SET next_at = now()`);
    await runtime?.close();
    // A restarted runtime sweeps the outbox at once.
    boot([]);
    await expect.poll(pending).toEqual([]);
    expect(texts()).toEqual(["Only once."]);
    expect(fake.replays).toEqual([fake.sendsTo(MAYA)[0]?.idempotencyKey]);
});

it("refuses a webhook with a bad signature, and a sender nobody knows", async () => {
    boot([]);
    const event = fake.inboundEvent(MAYA, "hi");
    expect((await fake.post(event, { secret: "whsec_" + btoa("wrong") })).status).toBe(401);
    // Someone identify doesn't know is refused with 200, so Linq doesn't retry for a day.
    const stranger = await fake.inbound("+15550199999", "who am I");
    expect(stranger.status).toBe(200);
    expect(fake.sendsTo("+15550199999")).toEqual([]);
});
