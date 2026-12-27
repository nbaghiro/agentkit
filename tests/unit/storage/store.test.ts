import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    memoryStore,
    newRunId,
    newWaitId,
    type RunEvent,
    type RunId,
    type RunRecord,
    type Store,
    type ApprovalWait,
} from "../../../sdk/src/storage/store.ts";
import { agent, ask, createRuntime } from "../../../sdk/src/runtime.ts";
import { scriptedModel, toolCall } from "../../../sdk/src/testing.ts";
import { postgres } from "../../../sdk/src/storage/postgres.ts";

const url = process.env.TEST_DATABASE_URL;
const schema = "sdk_test_" + randomUUID().replaceAll("-", "");
const pool = new Pool({ connectionString: url });
const sql = postgres({ pool, schema });
beforeAll(async () => {
    await sql.migrate();
    await sql.migrate();
});
afterAll(async () => {
    await sql.close();
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
});
const scope = { workspace: "workspace", user: "user" };
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function openWait(run: RunId, owner = scope): ApprovalWait {
    return {
        run,
        id: newWaitId(),
        callId: "call",
        tool: "test",
        input: {},
        kind: "approval",
        effect: "write",
        status: "open",
        workspace: owner.workspace,
        askedBy: owner.user,
        expires: new Date(Date.now() + 60000).toISOString(),
    };
}
function create(changes: Partial<RunRecord> = {}): RunRecord {
    const id = changes.id ?? newRunId();
    return {
        id,
        agent: "a",
        scope,
        input: "test",
        thread: "account",
        created: new Date().toISOString(),
        state: {
            messages: [],
            pending: [],
            results: [],
            steps: 0,
            usage: { input: 0, output: 0 },
            cost: 0,
            model: 0,
        },
        seq: 0,
        version: 0,
        waits: [openWait(id, changes.scope)],
        ...changes,
    };
}
function event(run: RunId, seq: number, delta = "t" + seq): RunEvent {
    return { type: "text", delta, run, seq, at: new Date().toISOString(), agent: "a" };
}
const done = {
    status: "done" as const,
    text: "",
    usage: { input: 1, output: 2 },
    cost: 0.5,
    waits: [],
};
it("validates the schema identifier before touching the database", () => {
    expect(() => postgres({ pool, schema: "bad-name" })).toThrow("Invalid schema");
});
// Every case runs on a fresh workspace, so the stores' shared state doesn't leak between them.
describe.each<[string, Store]>([
    ["memory", memoryStore()],
    ["postgres", sql],
])("%s store contract", (_, store) => {
    it("isolates scoped reads and mutations even with a valid record id", async () => {
        const run = create();
        expect(await store.save(run)).toBe(true);
        expect(await store.save(run)).toBe(false);
        for (const other of [
            { ...scope, user: "other" },
            { ...scope, workspace: "other" },
        ]) {
            expect(await store.get(other, run.id)).toBeUndefined();
            expect(await store.save({ ...run, version: 1, scope: other })).toBe(false);
            expect(await store.list(other, { thread: "account" })).toEqual([]);
            expect(await store.events(other, run.id)).toEqual([]);
        }
        expect(await store.waits("other", { id: run.waits[0]!.id })).toEqual([]);
        expect(await store.list(scope, { thread: "missing" })).toEqual([]);
        expect(await store.get(scope, "not-a-uuid")).toBeUndefined();
        expect(await store.waits(scope.workspace, { id: "not-a-uuid" })).toEqual([]);
        const original = await store.get(scope, run.id);
        original!.waits.length = 0;
        expect((await store.get(scope, run.id))?.waits).toHaveLength(1);
    });
    it("only accepts one write from competing responders, even with separate pools", async () => {
        const r = create();
        await store.save(r);
        const alternate = new Pool({ connectionString: url });
        const other = store === sql ? postgres({ pool: alternate, schema }) : store;
        try {
            const id = r.waits[0]!.id;
            const [[a], [b]] = await Promise.all([
                store.waits(scope.workspace, { id }),
                other.waits(scope.workspace, { id }),
            ]);
            const [first, second] = await Promise.all([
                store.get(a!.scope, a!.wait.run),
                other.get(b!.scope, b!.wait.run),
            ]);
            first!.waits[0]!.status = "approved";
            second!.waits[0]!.status = "declined";
            const saved = await Promise.all([store.save(first!), other.save(second!)]);
            expect(saved.filter(Boolean)).toHaveLength(1);
            expect((await other.get(scope, r.id))?.version).toBe(2);
            expect(await store.waits(scope.workspace, { id })).toEqual([]);
        } finally {
            await alternate.end();
        }
    });
    it("stores JSON the same way, rejects what JSON can't hold and lists unfinished runs", async () => {
        const r = create({ context: { at: new Date(0), gone: undefined, list: [undefined] } });
        expect(await store.save(r)).toBe(true);
        expect((await store.get(scope, r.id))?.context).toEqual({
            at: "1970-01-01T00:00:00.000Z",
            list: [null],
        });
        expect((await store.unfinished()).find((u) => u.id === r.id)).toMatchObject({
            status: "running",
            agent: "a",
            waits: [{ id: r.waits[0]!.id }],
        });
        const finished = create({ waits: [], result: done });
        await store.save(finished);
        expect((await store.unfinished()).map((u) => u.id)).not.toContain(finished.id);
        await expect(store.save(create({ context: { n: 1n } }))).rejects.toThrow(
            "a BigInt at .context.n",
        );
        for (const bad of ["a\u0000b", "a\ud800b"]) {
            await expect(store.save(create({ input: bad }))).rejects.toMatchObject({
                code: "invalid_input",
            });
            await expect(store.update(scope, "notes", () => ({ text: bad }))).rejects.toMatchObject(
                { code: "invalid_input" },
            );
        }
        await store.update(scope, "notes", () => ({ at: new Date(0), gone: undefined }));
        expect(await store.read(scope, "notes")).toEqual({ at: "1970-01-01T00:00:00.000Z" });
    });
    it("appends events with each save, reads them after a cursor and tells watchers", async () => {
        const r = create({ waits: [] });
        const heard: number[] = [];
        const stop = store.watch(r.id, () => heard.push(1));
        try {
            // Wakes may merge, and a watcher also wakes once when it starts listening, so each
            // save is followed by at least one wake rather than exactly one.
            expect(await store.save({ ...r, seq: 2 }, [event(r.id, 1), event(r.id, 2)])).toBe(true);
            await expect.poll(() => heard.length).toBeGreaterThanOrEqual(1);
            const before = heard.length;
            expect(
                await store.save({ ...r, seq: 3, version: 1, result: done }, [event(r.id, 3)]),
            ).toBe(true);
            await expect.poll(() => heard.length).toBeGreaterThan(before);
        } finally {
            stop();
        }
        expect((await store.events(scope, r.id)).map((e) => e.seq)).toEqual([1, 2, 3]);
        expect((await store.events(scope, r.id, { after: 1, limit: 1 })).map((e) => e.seq)).toEqual(
            [2],
        );
        // The record never carries the event log.
        expect(await store.get(scope, r.id)).not.toHaveProperty("events");
        // A seq that already exists is refused, with nothing written.
        await expect(
            store.save({ ...r, version: 2, result: done }, [event(r.id, 3)]),
        ).rejects.toThrow();
        expect((await store.get(scope, r.id))?.version).toBe(2);
        await store.redact(scope, r.id, [event(r.id, 2, "[erased]")]);
        await store.redact({ ...scope, user: "other" }, r.id, [event(r.id, 1, "x")]);
        expect((await store.events(scope, r.id)).map((e) => e.type === "text" && e.delta)).toEqual([
            "t1",
            "[erased]",
            "t3",
        ]);
        await expect(store.events(scope, r.id, { limit: 0 })).rejects.toMatchObject({
            code: "invalid_input",
        });
    });
    it("lists runs newest first in pages, with filters, and never the full record", async () => {
        const workspace = { workspace: "list-" + randomUUID(), user: "u" };
        const base = Date.parse("2026-01-01T00:00:00.000Z");
        const ids: string[] = [];
        for (let i = 0; i < 5; i++) {
            const r = create({
                scope: workspace,
                created: new Date(base + i * 1000).toISOString(),
                agent: i % 2 ? "odd" : "even",
                thread: i < 3 ? "t" : "u",
                waits: [],
                ...(i === 4 ? { result: done } : {}),
                state: { ...create().state, usage: { input: i, output: 1 }, cost: i },
            });
            ids.push(r.id);
            await store.save(r);
        }
        const first = await store.list(workspace, { limit: 2 });
        expect(first.map((r) => r.id)).toEqual([ids[4], ids[3]]);
        expect(first[0]).toEqual({
            id: ids[4],
            scope: workspace,
            agent: "even",
            thread: "u",
            created: new Date(base + 4000).toISOString(),
            status: "done",
            result: done,
            usage: { input: 4, output: 1 },
            cost: 4,
        });
        const next = await store.list(workspace, { limit: 2, before: ids[3]! });
        expect(next.map((r) => r.id)).toEqual([ids[2], ids[1]]);
        expect(
            (await store.list({ workspace: workspace.workspace }, { thread: "t" })).map(
                (r) => r.id,
            ),
        ).toEqual([ids[2], ids[1], ids[0]]);
        expect((await store.list(workspace, { agent: "odd" })).map((r) => r.id)).toEqual([
            ids[3],
            ids[1],
        ]);
        expect((await store.list(workspace, { status: "done" })).map((r) => r.id)).toEqual([
            ids[4],
        ]);
        expect(await store.list(workspace, { before: randomUUID() })).toEqual([]);
        await expect(store.list(workspace, { limit: 501 })).rejects.toMatchObject({
            code: "invalid_input",
        });
        expect(await store.usage(workspace)).toMatchObject({ input: 10, output: 5, cost: 10 });
        expect(
            await store.usage(workspace, {
                agent: "even",
                from: new Date(base + 1000).toISOString(),
                to: new Date(base + 4000).toISOString(),
            }),
        ).toMatchObject({ input: 2, output: 1, cost: 2 });
    });
    it("finds every open wait of a run, not only the first", async () => {
        const r = create();
        r.waits.push(openWait(r.id), { ...openWait(r.id), status: "approved" });
        await store.save(r);
        const [one, two, settled] = r.waits;
        expect((await store.waits(scope.workspace, { id: two!.id }))[0]).toMatchObject({
            wait: { id: two!.id },
            scope,
            thread: "account",
            created: r.created,
        });
        expect(await store.waits(scope.workspace, { id: settled!.id })).toEqual([]);
        const all = (await store.waits(scope.workspace)).map((w) => w.wait.id);
        expect(all).toEqual(expect.arrayContaining([one!.id, two!.id]));
        expect(all).not.toContain(settled!.id);
    });
    it.each(["open", "approved"] as const)(
        "erases attributed lookup rows from %s output reviews",
        async (status) => {
            const workspace = randomUUID();
            const owner = { workspace, user: "maya" };
            const model = scriptedModel([[toolCall("list_memories", {}, "locations")], "Ready"]);
            const bot = agent({
                name: "directory",
                instructions: "List locations",
                memory: {
                    memories: {
                        per: "workspace",
                        tools: true,
                        recall: { important: 0, relevant: 0 },
                    },
                },
                guardrails: { afterTool: () => ask() },
                model,
            });
            const runtime = createRuntime({
                store,
                agents: [bot],
                authorize: () => true,
                tracePrompts: true,
            });
            const author = runtime.for({ workspace, user: "lee" });
            const client = runtime.for(owner);
            try {
                const removed = await author.memory.add({
                    text: "Gate code 1234",
                    per: "workspace",
                });
                const kept = await client.memory.add({ text: "West gate", per: "workspace" });
                const run = client.run(bot, "Find the gate");
                const review = (await run.result).waits[0]!;
                expect(review).toMatchObject({ review: "output", input: [removed, kept] });
                if (status === "approved") await client.approve(review.id);
                await author.erase();
                expect((await client.waits.list({ status }))[0]?.input).toEqual(["[erased]", kept]);
                if (status === "open") await client.approve(review.id);
                expect((await client.runs.get(run.id))?.result?.text).toBe("Ready");
                expect((await client.waits.list({ status: "approved" }))[0]?.input).toEqual([
                    "[erased]",
                    kept,
                ]);
                expect(
                    JSON.stringify([
                        await store.get(owner, run.id),
                        await client.runs.events(run.id),
                    ]),
                ).not.toContain(removed.text);
                if (status === "open")
                    expect(JSON.stringify(model.requests.at(-1))).not.toContain(removed.text);
            } finally {
                await runtime.close();
            }
        },
    );
    it("pages visible approval history past 500 newer decisions for other reviewers", async () => {
        const workspace = randomUUID();
        const owner = { workspace, user: "buyer" };
        const sdk = createRuntime({
            store,
            async approvers(label) {
                return label === "finance" ? ["lee"] : ["pat"];
            },
        });
        const buyer = sdk.for(owner);
        const reviewer = sdk.for({ workspace, user: "lee" });
        const team = sdk.workspace(workspace);
        const save = async (
            user: string,
            thread: string,
            label: string,
            count: number,
            created: string,
        ) => {
            const r = create({
                scope: { workspace, user },
                thread,
                created,
                waits: [],
                result: done,
            });
            r.waits = Array.from({ length: count }, () => ({
                ...openWait(r.id, { workspace, user }),
                status: "approved" as const,
                approvers: label,
            }));
            expect(await store.save(r)).toBe(true);
            return r.waits[0]!.id;
        };
        try {
            const oldest = await save("buyer", "orders", "finance", 1, "2025-01-01T00:00:00.000Z");
            const recent = await save("buyer", "orders", "finance", 1, "2025-01-02T00:00:00.000Z");
            const hidden = await save(
                "another",
                "claims",
                "legal",
                500,
                "2025-01-03T00:00:00.000Z",
            );
            const status = "approved" as const;
            expect((await buyer.waits.list({ status })).map((w) => w.id)).toEqual([recent, oldest]);
            expect((await reviewer.waits.list({ status, limit: 1 })).map((w) => w.id)).toEqual([
                recent,
            ]);
            expect(
                (await reviewer.waits.list({ status, before: recent })).map((w) => w.id),
            ).toEqual([oldest]);
            expect(await reviewer.waits.list({ status, before: hidden })).toEqual([]);
            expect(await reviewer.waits.list({ status, thread: "claims" })).toEqual([]);
            expect(await reviewer.waits.list({ status, kind: "question" })).toEqual([]);
            const orders = await team.waits.list({ status, thread: "orders" });
            expect(orders.map((w) => w.id)).toEqual([recent, oldest]);
            expect(orders[0]).not.toHaveProperty("input");
            const page = await team.waits.list({ status });
            expect(page).toHaveLength(500);
            expect(
                (await team.waits.list({ status, before: page.at(-1)!.id })).map((w) => w.id),
            ).toEqual([recent, oldest]);
            await expect(buyer.waits.list({ limit: 501 })).rejects.toMatchObject({
                code: "invalid_input",
            });
        } finally {
            await sdk.close();
        }
    });

    it("deduplicates external thread messages by both author and platform id across upgrades", async () => {
        const workspace = randomUUID();
        const rt = createRuntime({ store, authorize: () => true });
        const first = rt.for({ workspace, user: "team:1" });
        const second = rt.for({ workspace, user: "team" });
        try {
            for (const thread of ["new", "existing"]) {
                if (thread === "existing")
                    await store.append({ workspace, user: "team:1" }, thread, "shared", {
                        role: "user",
                        id: "external:team:1:status",
                        text: "First",
                        author: "team:1",
                        at: new Date().toISOString(),
                    });
                const one = await first.threads.add(thread, {
                    id: "status",
                    text: "First",
                    audience: "shared",
                });
                const two = await second.threads.add(thread, {
                    id: "1:status",
                    text: "Second",
                    audience: "shared",
                });
                expect(one.id).not.toBe(two.id);
                expect(await second.threads.add(thread, { id: "1:status", text: "Retry" })).toEqual(
                    two,
                );
                expect(await first.threads.add(thread, { id: "status", text: "Retry" })).toEqual(
                    one,
                );
                expect((await first.threads.messages(thread)).map((m) => m.text)).toEqual([
                    "First",
                    "Second",
                ]);
            }
        } finally {
            await rt.close();
        }
    });

    it("keeps settled waits for a second answer and drops them on erase", async () => {
        const owner = { workspace: scope.workspace, user: "settled-" + randomUUID() };
        const r = create({ scope: owner });
        const [wait] = r.waits;
        await store.save(r);
        r.waits = [{ ...wait!, status: "approved", answer: { by: "lee", at: r.created } }];
        r.version++;
        await store.save(r);
        r.waits = [];
        r.version++;
        await store.save(r);
        expect(await store.waits(scope.workspace, { id: wait!.id })).toEqual([]);
        expect(await store.wait(scope.workspace, wait!.id)).toMatchObject({
            wait: { id: wait!.id, status: "approved", answer: { by: "lee" } },
            scope: owner,
        });
        expect(await store.wait("elsewhere", wait!.id)).toBeUndefined();
        await store.erase(owner);
        expect(await store.wait(scope.workspace, wait!.id)).toBeUndefined();
    });
    it("keeps a delivery in the outbox, saved with its run, until it is marked delivered", async () => {
        const r = create({ waits: [], result: done });
        await store.save(r, [event(r.id, 1)], [1]);
        expect(await store.outbox({ run: r.id })).toEqual([
            { run: r.id, seq: 1, scope, attempts: 0, due: true, created: r.created },
        ]);
        expect((await store.outbox()).map((o) => o.run)).toContain(r.id);
        await store.delivered(r.id, 1);
        await store.delivered(r.id, 1);
        expect(await store.outbox({ run: r.id })).toEqual([]);
        // A save that loses the version race writes no delivery.
        const stale = { ...r, version: 0 };
        expect(await store.save(stale, [event(r.id, 2)], [2])).toBe(false);
        expect(await store.outbox({ run: r.id })).toEqual([]);
    });
    it("backs off failed deliveries, keeps dead ones out and pages past the rest", async () => {
        const runs = [create({ waits: [], result: done }), create({ waits: [], result: done })];
        const mine = { ...create({ waits: [], result: done }), app: "one" };
        for (const r of [...runs, mine])
            expect(await store.save(r, [event(r.id, 1), event(r.id, 2)], [1, 2])).toBe(true);
        const [a, b] = runs.map((r) => r.id).sort();
        await store.undelivered(a!, 1, {
            error: "down",
            retry: new Date(Date.now() + 60_000).toISOString(),
        });
        await store.undelivered(a!, 2, { error: "gone" });
        const due = (await store.outbox({ app: "" })).filter((o) => o.run === a || o.run === b);
        expect(due.map((o) => [o.run, o.seq])).toEqual([
            [b, 1],
            [b, 2],
        ]);
        expect(await store.outbox({ app: "", run: b!, after: { run: b!, seq: 1 } })).toMatchObject([
            { run: b, seq: 2, attempts: 0 },
        ]);
        expect(await store.outbox({ app: "one" })).toMatchObject([
            { run: mine.id, seq: 1 },
            { run: mine.id, seq: 2 },
        ]);
        await store.notices({});
        const notice = {
            id: "notice-" + randomUUID(),
            scope,
            thread: "linq:chat",
            audience: "private" as const,
            text: "stopped",
        };
        await store.enqueue(notice);
        await store.enqueue({ ...notice, text: "again" });
        expect(await store.notices({ id: notice.id, app: "" })).toEqual([
            { ...notice, attempts: 0 },
        ]);
        await store.noticed(notice.id, {
            error: "down",
            retry: new Date(Date.now() + 60_000).toISOString(),
        });
        expect(await store.notices({ id: notice.id })).toEqual([]);
        await store.noticed(notice.id);
        await store.erase(scope);
    });
    it("keeps threads per owner, refuses a second audience and pages messages", async () => {
        const workspace = "threads-" + randomUUID();
        const maya = { workspace, user: "maya" };
        const lee = { workspace, user: "lee" };
        const shared = { workspace, user: "" };
        const message = (id: string, author: string) => ({
            id,
            role: "user" as const,
            author,
            text: "hello " + id,
            at: new Date().toISOString(),
        });
        await store.append(maya, "dm", "private", message("1", "maya"));
        await store.append(maya, "dm", "private", message("1", "maya"));
        await store.append(maya, "dm", "private", message("2", "maya"));
        // Another person's private thread with the same id is theirs alone.
        await store.append(lee, "dm", "private", message("3", "lee"));
        await expect(
            store.append(maya, "dm", "shared", message("4", "maya")),
        ).rejects.toMatchObject({ code: "invalid_input" });
        await store.append(lee, "room", "shared", message("5", "lee"));
        await store.append(maya, "room", "shared", message("6", "maya"), {
            to: "billing",
            note: "n",
            person: false,
        });
        await expect(
            store.append(maya, "room", "private", message("7", "maya")),
        ).rejects.toMatchObject({ code: "invalid_input" });
        expect(await store.thread(maya, "dm")).toEqual({
            id: "dm",
            audience: "private",
            participants: ["maya"],
        });
        expect(await store.thread(shared, "room")).toEqual({
            id: "room",
            audience: "shared",
            participants: ["lee", "maya"],
            holder: "billing",
        });
        await store.append(lee, "room", "shared", message("8", "lee"), {
            to: "sam",
            note: "n",
            person: true,
        });
        expect(await store.thread(shared, "room")).toMatchObject({ handedOff: "sam" });
        expect(await store.thread(shared, "room")).not.toHaveProperty("holder");
        expect((await store.threads(maya)).map((t) => t.id)).toEqual(["dm"]);
        expect((await store.messages(maya, "dm")).map((m) => m.id)).toEqual(["1", "2"]);
        expect((await store.messages(shared, "room", { limit: 2 })).map((m) => m.id)).toEqual([
            "6",
            "8",
        ]);
        expect(
            (await store.messages(shared, "room", { before: "6", limit: 5 })).map((m) => m.id),
        ).toEqual(["5"]);
        expect(await store.messages(shared, "room", { before: "missing" })).toEqual([]);
        await expect(
            store.append(maya, "dm", "private", { ...message("9", "maya"), text: "a\u0000" }),
        ).rejects.toMatchObject({ code: "invalid_input" });
    });
    it("keeps one row per memory and changes one at a time", async () => {
        const owner = { workspace: "notes-" + randomUUID(), user: "maya" };
        const note = (id: string) => ({
            id,
            per: "user" as const,
            owner: "maya",
            author: "maya",
            text: "note " + id,
            importance: 0.5,
            updated: new Date(0).toISOString(),
        });
        await store.remember(owner, note("a"));
        await store.remember(owner, note("b"));
        expect(await store.revise(owner, "a", { text: "changed", updated: "x" })).toBe(true);
        expect(await store.revise(owner, "b", null)).toBe(true);
        expect(await store.revise(owner, "b", null)).toBe(false);
        expect(await store.revise({ ...owner, user: "lee" }, "a", null)).toBe(false);
        expect(await store.memories(owner)).toEqual([
            { ...note("a"), text: "changed", updated: "x" },
        ]);
    });
    it("erases a person's data and their part of shared threads, leaving others", async () => {
        const workspace = "erase-" + randomUUID();
        const maya = { workspace, user: "maya" };
        const lee = { workspace, user: "lee" };
        const shared = { workspace, user: "" };
        const run = create({ scope: maya, waits: [], result: done });
        await store.save(run, [event(run.id, 1)]);
        const kept = create({ scope: lee, waits: [], result: done });
        await store.save(kept);
        const say = (id: string, author: string, role: "user" | "assistant", from?: RunId) => ({
            id,
            role,
            author,
            text: id,
            at: new Date().toISOString(),
            ...(from ? { run: from } : {}),
        });
        await store.append(maya, "room", "shared", say("maya-said", "maya", "user"));
        await store.append(maya, "room", "shared", say("reply", "a", "assistant", run.id));
        await store.append(lee, "room", "shared", say("lee-said", "lee", "user"));
        await store.append(maya, "dm", "private", say("secret", "maya", "user"));
        const memory = (id: string, author: string) => ({
            id,
            per: "workspace" as const,
            owner: workspace,
            author,
            text: id,
            importance: 0.5,
            updated: "x",
        });
        await store.remember(shared, memory("by-maya", "maya"));
        await store.remember(shared, memory("by-lee", "lee"));
        await store.remember(maya, { ...memory("mine", "maya"), per: "user", owner: "maya" });
        await store.update(maya, "grants", () => [1]);
        await store.erase(maya);
        expect(await store.get(maya, run.id)).toBeUndefined();
        expect(await store.events(maya, run.id)).toEqual([]);
        expect(await store.get(lee, kept.id)).toBeDefined();
        expect((await store.messages(shared, "room")).map((m) => m.id)).toEqual(["lee-said"]);
        expect((await store.thread(shared, "room"))?.participants).toEqual(["lee"]);
        expect(await store.thread(maya, "dm")).toBeUndefined();
        expect((await store.memories(shared)).map((m) => m.id)).toEqual(["by-lee"]);
        expect(await store.memories(maya)).toEqual([]);
        expect(await store.read(maya, "grants")).toBeUndefined();
    });
    it("serves serial work first come first served and lets a waiter give up", async () => {
        const key = "serial-" + randomUUID();
        const order: string[] = [];
        const holder = Promise.withResolvers<void>();
        const first = store.serial("w", key, async () => {
            order.push("first");
            await holder.promise;
        });
        await tick(20);
        const quitter = new AbortController();
        const second = store.serial("w", key, async () => order.push("second"), {
            signal: quitter.signal,
        });
        await tick(20);
        const third = store.serial("w", key, async () => order.push("third"));
        await tick(20);
        quitter.abort(new Error("stopped"));
        await expect(second).rejects.toThrow("stopped");
        expect(order).toEqual(["first"]);
        holder.resolve();
        await Promise.all([first, third]);
        expect(order).toEqual(["first", "third"]);
        await expect(
            store.serial("w", key, async () => 1, { signal: AbortSignal.abort() }),
        ).rejects.toThrow();
        expect(await store.serial("w", key, async () => "free")).toBe("free");
    });
    it("records which runtimes are alive", async () => {
        const id = randomUUID();
        await store.beat(id, Date.now());
        expect(await store.alive(Date.now() - 1000)).toContain(id);
        await store.beat(id, Date.now() - 5000);
        expect(await store.alive(Date.now() - 1000)).not.toContain(id);
    });
});

describe("postgres", () => {
    it("migrates a fresh schema once when several stores start at the same moment", async () => {
        const pools = [1, 2, 3].map(() => new Pool({ connectionString: url, max: 2 }));
        try {
            for (let round = 0; round < 3; round++) {
                const fresh = "sdk_race_" + randomUUID().replaceAll("-", "");
                try {
                    await Promise.all(
                        pools.map((p) => postgres({ pool: p, schema: fresh }).migrate()),
                    );
                    const { rows } = await pool.query(
                        `SELECT version FROM ${fresh}.sdk_migrations ORDER BY version`,
                    );
                    expect(rows).toEqual([
                        { version: 1 },
                        { version: 2 },
                        { version: 3 },
                        { version: 4 },
                    ]);
                    const indexes = await pool.query(
                        "SELECT indexname FROM pg_indexes WHERE schemaname=$1 AND tablename='sdk_outbox'",
                        [fresh],
                    );
                    expect(
                        indexes.rows.map((r: { indexname: string }) => r.indexname).sort(),
                    ).toEqual(["sdk_outbox_due", "sdk_outbox_pkey"]);
                } finally {
                    await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
                }
            }
        } finally {
            await Promise.all(pools.map((p) => p.end()));
        }
    }, 20_000);
    it("records applied migrations and checks the version when it may not migrate", async () => {
        const { rows } = await pool.query(`SELECT version FROM ${schema}.sdk_migrations`);
        expect(rows).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }]);
        const fresh = "sdk_fresh_" + randomUUID().replaceAll("-", "");
        try {
            const checked = postgres({ pool, schema: fresh, migrate: false });
            await expect(checked.list(scope)).rejects.toMatchObject({ code: "invalid_config" });
            // Concurrent first uses migrate once between them.
            const stores = [postgres({ pool, schema: fresh }), postgres({ pool, schema: fresh })];
            await Promise.all(stores.map((s) => s.list(scope)));
            expect(await checked.list(scope)).toEqual([]);
            await pool.query(`INSERT INTO ${fresh}.sdk_migrations(version,name) VALUES (99,'x')`);
            await expect(postgres({ pool, schema: fresh }).list(scope)).rejects.toThrow(
                "newer than this SDK",
            );
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
        }
    });
    it("leaves conflicting tables untouched and rolls back the whole migration", async () => {
        const occupied = "occupied_" + randomUUID().replaceAll("-", "");
        try {
            await pool.query(`CREATE SCHEMA ${occupied};
                CREATE TABLE ${occupied}.sdk_runs (id text PRIMARY KEY);
                INSERT INTO ${occupied}.sdk_runs VALUES ('existing');`);
            await expect(postgres({ pool, schema: occupied }).migrate()).rejects.toMatchObject({
                code: "42P07",
            });
            expect((await pool.query(`SELECT * FROM ${occupied}.sdk_runs`)).rows).toEqual([
                { id: "existing" },
            ]);
            const { rows } = await pool.query(
                "SELECT table_name FROM information_schema.tables WHERE table_schema = $1",
                [occupied],
            );
            expect(rows).toEqual([{ table_name: "sdk_runs" }]);
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS ${occupied} CASCADE`);
        }
    });
    it("looks runs up by an index on the uuid id", async () => {
        const { rows } = await pool.query<{ "QUERY PLAN": unknown }>(
            `EXPLAIN (FORMAT JSON) SELECT record FROM ${schema}.sdk_runs
            WHERE id=$1 AND workspace=$2 AND actor=$3`,
            [randomUUID(), "w", "u"],
        );
        const plan = JSON.stringify(rows[0]?.["QUERY PLAN"]);
        // The id is matched as a uuid inside an index condition, never cast to text.
        expect(plan).toMatch(/"Index Cond":"[^"]*\(id = '[^']+'::uuid\)/);
        expect(plan).not.toContain("::text = ");
    });
    it("holds no connection while serial work waits or runs", async () => {
        const name = "sdk-serial-" + randomUUID();
        const small = new Pool({ connectionString: url, max: 2, application_name: name });
        const store = postgres({ pool: small, schema });
        try {
            const key = randomUUID();
            const gate = Promise.withResolvers<void>();
            const turns = Array.from({ length: 6 }, (_, i) =>
                store.serial("w", key, async () => {
                    // Work inside the lock still gets a pooled connection.
                    await small.query("SELECT 1");
                    if (i === 0) await gate.promise;
                    return i;
                }),
            );
            await tick(300);
            const { rows } = await pool.query<{ n: string }>(
                "SELECT count(*) AS n FROM pg_stat_activity WHERE application_name=$1",
                [name],
            );
            // At most the pool's two connections and the shared listener.
            expect(Number(rows[0]?.n)).toBeLessThanOrEqual(3);
            gate.resolve();
            expect(await Promise.all(turns)).toEqual([0, 1, 2, 3, 4, 5]);
        } finally {
            await store.close();
            await small.end();
        }
    });
    it("expires a lease even when the only connection is busy renewing it", async () => {
        const small = new Pool({ connectionString: url, max: 1 });
        const holder = postgres({ pool: small, schema, lockTtl: 300 });
        const key = randomUUID();
        try {
            await holder.serial("w", key, async (held) => {
                const busy = await small.connect();
                try {
                    await new Promise((resolve) => setTimeout(resolve, 420));
                    await sql.serial("w", key, async (next) => {
                        expect(next.aborted).toBe(false);
                        expect(held.aborted).toBe(true);
                        expect(small.waitingCount).toBeLessThanOrEqual(1);
                    });
                } finally {
                    busy.release();
                }
                const actor = { workspace: "w", user: "expired" };
                await expect(holder.update(actor, key, () => "stale")).rejects.toThrow(
                    "Lost the lock",
                );
                expect(await sql.read(actor, key)).toBeUndefined();
            });
        } finally {
            await holder.close();
            await small.end();
        }
    });
    it("tells a holder that lost its ticket, before anyone else can act on the lock", async () => {
        const fast = postgres({ pool, schema, lockTtl: 300 });
        try {
            const key = randomUUID();
            const lock = JSON.stringify(["w", key]);
            const reason = await fast.serial("w", key, async (held) => {
                await pool.query(`UPDATE ${schema}.sdk_locks SET expires=now() WHERE key=$1`, [
                    lock,
                ]);
                await new Promise<void>((resolve) =>
                    held.addEventListener("abort", () => resolve()),
                );
                return String(held.reason);
            });
            expect(reason).toContain("Lost the lock");
            // The lock is free again for the next caller.
            expect(await fast.serial("w", key, async () => "next")).toBe("next");
        } finally {
            await fast.close();
        }
    });
    async function ticketsFor(key: string) {
        const { rows } = await pool.query<{ ticket: string }>(
            `SELECT ticket FROM ${schema}.sdk_locks WHERE key=$1 ORDER BY ticket`,
            [JSON.stringify(["w", key])],
        );
        return rows.map((row) => row.ticket);
    }
    it("times out behind a live holder and removes only the waiting ticket", async () => {
        const key = randomUUID();
        const impatient = postgres({ pool, schema, lockTimeout: 100 });
        try {
            await sql.serial("w", key, async () => {
                const holder = await ticketsFor(key);
                expect(holder).toHaveLength(1);
                await expect(impatient.serial("w", key, async () => 1)).rejects.toThrow(
                    "Timed out",
                );
                await expect.poll(() => ticketsFor(key)).toEqual(holder);
            });
            expect(await ticketsFor(key)).toEqual([]);
        } finally {
            await impatient.close();
        }
    });
    it("ends the acquisition deadline once the holder starts working", async () => {
        const holder = postgres({ pool, schema, lockTimeout: 500 });
        try {
            await holder.migrate();
            const value = await holder.serial("w", randomUUID(), async (held) => {
                await new Promise((resolve) => setTimeout(resolve, 600));
                held.throwIfAborted();
                return "done";
            });
            expect(value).toBe("done");
        } finally {
            await holder.close();
        }
    });
    it("moves a queued caller past a holder that stopped renewing", async () => {
        const key = randomUUID();
        const lock = JSON.stringify(["w", key]);
        const holder = await pool.query<{ ticket: string }>(
            `INSERT INTO ${schema}.sdk_locks(key, expires) VALUES ($1, 'infinity') RETURNING ticket`,
            [lock],
        );
        const queued = sql.serial("w", key, async () => "after");
        try {
            await expect.poll(() => ticketsFor(key), { timeout: 5000 }).toHaveLength(2);
        } finally {
            await pool.query(
                `UPDATE ${schema}.sdk_locks SET expires=clock_timestamp() WHERE key=$1 AND ticket=$2`,
                [lock, holder.rows[0]!.ticket],
            );
        }
        expect(await queued).toBe("after");
        expect(await ticketsFor(key)).toEqual([]);
    });
    it("rejects a late ticket when PostgreSQL holds the queue past the deadline", async () => {
        const key = randomUUID();
        const lock = JSON.stringify(["w", key]);
        const contender = postgres({ pool, schema, lockTimeout: 200 });
        await contender.migrate();
        const guard = await pool.connect();
        const effects: string[] = [];
        try {
            await guard.query("BEGIN");
            await guard.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
                schema + "|lock|" + lock,
            ]);
            const decision = contender.serial("w", key, async () => effects.push("sent"));
            await expect(decision).rejects.toThrow("Timed out");
            await guard.query("COMMIT");
            await sql.serial("w", key, async () => effects.push("next"));
            expect(effects).toEqual(["next"]);
            expect(await ticketsFor(key)).toEqual([]);
        } finally {
            await guard.query("ROLLBACK");
            guard.release();
            await contender.close();
        }
    });

    it("does not execute after the lock deadline when a queue read stalls", async () => {
        const key = randomUUID();
        const lock = JSON.stringify(["w", key]);
        const contender = postgres({ pool, schema, lockTimeout: 2000 });
        await contender.migrate();
        const guard = await pool.connect();
        const effects: string[] = [];
        try {
            await guard.query(
                `INSERT INTO ${schema}.sdk_locks(key,expires) VALUES ($1,'infinity')`,
                [lock],
            );
            const decision = expect(
                contender.serial("w", key, async () => effects.push("late")),
            ).rejects.toThrow("Timed out");
            await expect.poll(() => ticketsFor(key)).toHaveLength(2);
            await guard.query("BEGIN");
            await guard.query(`LOCK TABLE ${schema}.sdk_locks IN ACCESS EXCLUSIVE MODE`);
            await guard.query(
                `UPDATE ${schema}.sdk_locks SET expires=clock_timestamp() WHERE key=$1 AND expires='infinity'`,
                [lock],
            );
            await decision;
            await guard.query("COMMIT");
            await expect.poll(() => ticketsFor(key), { timeout: 5000 }).toEqual([]);
            expect(effects).toEqual([]);
        } finally {
            await guard.query("ROLLBACK");
            guard.release();
            await contender.close();
        }
    });

    it("tells a watcher in another process about saved events through one listener", async () => {
        const other = new Pool({ connectionString: url });
        const writer = postgres({ pool: other, schema });
        try {
            const r = create({ waits: [] });
            const heard: string[] = [];
            const stops = [1, 2, 3].map((n) => sql.watch(r.id, () => heard.push("w" + n)));
            // A watcher wakes when its listener is ready and on each save after that, so after
            // the save every one of them has woken at least once.
            await writer.save(r, [event(r.id, 1)]);
            await expect.poll(() => new Set(heard).size, { interval: 10, timeout: 10_000 }).toBe(3);
            for (const stop of stops) stop();
        } finally {
            await writer.close();
            await other.end();
        }
    });
});
it("serializes turns and memory writes across two PostgreSQL pools", async () => {
    const peer = new Pool({ connectionString: url });
    const other = postgres({ pool: peer, schema });
    try {
        const { createRuntime, agent } = await import("../../../sdk/src/runtime.ts");
        const { scriptedModel } = await import("../../../sdk/src/testing.ts");
        const model = scriptedModel(["first", "second"]);
        const a = agent({
            name: "inbox",
            instructions: "reply",
            model,
            memory: { memories: "workspace" },
        });
        const clients = [sql, other].map((store, index) =>
            createRuntime({
                store,
                scope: { workspace: "team", user: "user" + index },
                agents: [a],
                authorize: () => true,
            }),
        );
        await Promise.all(
            clients.map((c) =>
                c.memory.add({ per: "workspace", text: "Product guide", importance: 1 }),
            ),
        );
        expect(await clients[0]!.memory.list()).toHaveLength(2);
        await Promise.all(
            clients.map(
                (c) => c.run(a, "question", { thread: "group", audience: "shared" }).result,
            ),
        );
        expect(model.requests[1]?.messages[1]).toEqual({
            role: "assistant",
            content: [{ type: "text", text: "first" }],
        });
        expect(model.requests[1]?.system).toContain("Product guide");
        expect(await clients[1]!.threads.messages("group")).toHaveLength(4);
        await clients[0]!.erase();
        expect(await clients[1]!.threads.messages("group")).toHaveLength(2);
    } finally {
        await other.close();
        await peer.end();
    }
    // The first import of the runtime is compiled here when this test runs first.
}, 20_000);
