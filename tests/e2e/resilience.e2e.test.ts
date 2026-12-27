import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { agent, createRuntime, tool } from "@agentkit/sdk";
import { createWorker, temporal } from "@agentkit/sdk/temporal";
import { TEST_TEMPORAL_ADDRESS } from "../support/stack.ts";
import { postgres } from "@agentkit/sdk/postgres";
import { scriptedModel, toolCall } from "@agentkit/sdk/testing";
import { z } from "zod";

const buyer = { workspace: "shop", user: "maya" };
const database = () => new Pool({ connectionString: process.env.TEST_DATABASE_URL });
const fresh = () => "sdk_" + randomUUID().replaceAll("-", "");

function orders(pool: Pool, schema: string, resume = false) {
    const notify = tool({
        name: "notify",
        description: "Notify the customer",
        effect: "send",
        input: z.object({ order: z.number() }),
        async run({ order }, ctx) {
            await pool.query(`INSERT INTO ${schema}.sent VALUES ($1,$2,$3)`, [
                ctx.callId,
                ctx.user,
                order,
            ]);
            return { sent: order };
        },
    });
    return agent({
        name: "orders",
        instructions: "Update customers",
        tools: [notify],
        model: scriptedModel(
            resume ? ["Delivered"] : [[toolCall("notify", { order: 42 }, "send")], "Delivered"],
        ),
    });
}

it("migrates a v3 store with a pending approval and an interrupted run before resuming writes", async () => {
    const pool = database();
    const schema = fresh();
    const store = postgres({ pool, schema, migrate: false });
    const id = "c4c717f3-8dac-4eaa-aec2-aa156f3c1946";
    const active = "875bfa8d-479f-4018-9d2f-c46548d57410";
    try {
        const sql = readFileSync(new URL("../fixtures/postgres-v3.sql", import.meta.url), "utf8");
        await pool.query(sql.replaceAll("fixture_v3", schema));
        await pool.query(`CREATE TABLE ${schema}.sent(id text,actor text,order_id int)`);
        await expect(store.get(buyer, id)).rejects.toMatchObject({ code: "invalid_config" });
        const original = await pool.query<{ data: unknown }>(
            `SELECT data FROM ${schema}.sdk_events WHERE run=$1 ORDER BY seq`,
            [id],
        );
        expect(original.rowCount).toBeGreaterThan(0);
        await Promise.all([store.migrate(), postgres({ pool, schema }).migrate()]);
        await store.migrate();
        const versions = await pool.query<{ version: number }>(
            `SELECT version FROM ${schema}.sdk_migrations ORDER BY version`,
        );
        expect(versions.rows.map((r) => r.version)).toEqual([1, 2, 3, 4]);
        const sdk = createRuntime({
            store,
            scope: buyer,
            agents: [orders(pool, schema, true)],
            instance: "warehouse",
        });
        try {
            await expect
                .poll(async () => (await sdk.runs.get(active))?.result)
                .toMatchObject({ status: "failed", code: "interrupted" });
            expect(await sdk.runs.events(id)).toEqual(original.rows.map((r) => r.data));
            expect(await sdk.memory.list()).toMatchObject([{ text: "Deliver after noon" }]);
            expect(await sdk.threads.messages("order-42")).toMatchObject([
                { text: "Send the update on order 42" },
            ]);
            const [review] = await sdk.waits.list();
            expect(review).toMatchObject({ kind: "approval", run: id, input: { order: 42 } });
            expect((await pool.query(`SELECT * FROM ${schema}.sent`)).rowCount).toBe(0);
            expect((await sdk.approve(review!.id)).result?.status).toBe("done");
            expect((await sdk.approve(review!.id)).status).toBe("already");
            expect((await pool.query(`SELECT * FROM ${schema}.sent`)).rows).toEqual([
                { id: review!.callId, actor: "maya", order_id: 42 },
            ]);
            expect((await sdk.runs.events(id)).at(-1)?.type).toBe("done");
        } finally {
            await sdk.close();
        }
    } finally {
        await store.close();
        await pool.end();
    }
});

async function databaseLink() {
    const destination = new URL(process.env.TEST_DATABASE_URL!);
    const postgresPort = Number(destination.port);
    const sockets = new Set<Socket>();
    let offline = false;
    const server = createServer((incoming) => {
        if (offline) {
            incoming.destroy();
            return;
        }
        const upstream = createConnection({ host: destination.hostname, port: postgresPort });
        for (const socket of [incoming, upstream]) {
            sockets.add(socket);
            socket.on("error", () => socket.destroy());
            socket.once("close", () => {
                sockets.delete(socket);
                incoming.destroy();
                upstream.destroy();
            });
        }
        incoming.pipe(upstream).pipe(incoming);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP port");
    destination.port = String(address.port);
    function disconnect() {
        offline = true;
        for (const socket of sockets) socket.destroy();
    }
    return {
        url: destination.href,
        disconnect,
        reconnect() {
            offline = false;
        },
        async close() {
            disconnect();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

it("keeps an approval open through backend termination and an interrupted PostgreSQL connection", async () => {
    const admin = database();
    const link = await databaseLink();
    const schema = fresh();
    const pool = new Pool({
        connectionString: link.url,
        application_name: schema,
        connectionTimeoutMillis: 3000,
    });
    const disconnects: Error[] = [];
    pool.on("error", (e) => disconnects.push(e));
    const store = postgres({ pool, schema });
    const sdk = createRuntime({ store, scope: buyer, agents: [orders(admin, schema)] });
    try {
        await store.migrate();
        await admin.query(`CREATE TABLE ${schema}.sent(id text,actor text,order_id int)`);
        const run = sdk.run("orders", "Notify the customer about order 42");
        const [review] = (await run.result).waits;
        expect(review?.kind).toBe("approval");
        const terminated = await admin.query(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1 AND state='idle'",
            [schema],
        );
        expect(terminated.rowCount).toBeGreaterThan(0);
        await expect.poll(() => disconnects.length).toBeGreaterThan(0);
        expect((await sdk.waits.get(review!.id))?.status).toBe("open");
        const lock = await admin.connect();
        try {
            await lock.query("BEGIN");
            await lock.query(`LOCK TABLE ${schema}.sdk_waits IN ACCESS EXCLUSIVE MODE`);
            const response = sdk.approve(review!.id).then(
                (a) => a.status,
                () => "disconnected",
            );
            await expect
                .poll(
                    async () =>
                        (
                            await admin.query(
                                "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1 AND wait_event_type='Lock'",
                                [schema],
                            )
                        ).rowCount,
                )
                .toBeGreaterThan(0);
            link.disconnect();
            expect(await response).toBe("disconnected");
        } finally {
            await lock.query("ROLLBACK");
            lock.release();
        }
        await expect(sdk.approve(review!.id)).rejects.toThrow();
        expect((await admin.query(`SELECT * FROM ${schema}.sent`)).rowCount).toBe(0);
        link.reconnect();
        expect((await sdk.waits.get(review!.id))?.status).toBe("open");
        expect((await sdk.approve(review!.id)).result?.status).toBe("done");
        expect((await sdk.approve(review!.id)).status).toBe("already");
        expect((await admin.query(`SELECT * FROM ${schema}.sent`)).rows).toEqual([
            { id: review!.callId, actor: "maya", order_id: 42 },
        ]);
        expect((await sdk.runs.events(run.id)).filter((e) => e.type === "done")).toHaveLength(1);
    } finally {
        link.reconnect();
        await sdk.close();
        await store.close();
        await pool.end();
        await link.close();
        await admin.end();
    }
});

it.each(["immediate", "graceful"])("handles an approval racing %s shutdown", async (mode) => {
    const pool = database();
    const schema = fresh();
    const store = postgres({ pool, schema });
    const sdk = createRuntime({ store, scope: buyer, agents: [orders(pool, schema)] });
    try {
        await store.migrate();
        await pool.query(`CREATE TABLE ${schema}.sent(id text,actor text,order_id int)`);
        const run = sdk.run("orders", "Notify the customer");
        const [review] = (await run.result).waits;
        const approval = sdk.approve(review!.id);
        const check =
            mode === "immediate"
                ? expect(approval).rejects.toMatchObject({ code: "unavailable" })
                : expect(approval).resolves.toMatchObject({
                      status: "approved",
                      result: { status: "done" },
                  });
        await Promise.all([sdk.close(mode === "graceful" ? { wait: "10s" } : {}), sdk.close()]);
        await check;
        expect(await store.alive(0)).toEqual([]);
        expect((await pool.query(`SELECT * FROM ${schema}.sent`)).rowCount).toBe(
            mode === "immediate" ? 0 : 1,
        );
        const next = createRuntime({ store, scope: buyer, agents: [orders(pool, schema, true)] });
        try {
            expect((await next.approve(review!.id)).status).toBe(
                mode === "immediate" ? "approved" : "already",
            );
            expect((await pool.query(`SELECT * FROM ${schema}.sent`)).rows).toEqual([
                { id: review!.callId, actor: buyer.user, order_id: 42 },
            ]);
        } finally {
            await next.close();
        }
    } finally {
        await sdk.close();
        await store.close();
        await pool.end();
    }
});

async function blockTable(pool: Pool, table: string, during: () => Promise<void>) {
    const connection = await pool.connect();
    try {
        await connection.query("BEGIN");
        await connection.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
        await during();
    } finally {
        await connection.query("ROLLBACK");
        connection.release();
    }
}

it("expires an overdue approval after PostgreSQL recovers without restarting", async () => {
    const pool = new Pool({
        connectionString: process.env.TEST_DATABASE_URL,
        options: "-c lock_timeout=150ms",
    });
    const schema = fresh();
    const store = postgres({ pool, schema });
    const warnings: string[] = [];
    const sdk = createRuntime({
        store,
        scope: buyer,
        agents: [orders(pool, schema)],
        policy: () => ({ waitsExpire: "2s" }),
        logger: {
            error() {},
            warn(_, message) {
                warnings.push(message);
            },
        },
    });
    try {
        await store.migrate();
        await pool.query(`CREATE TABLE ${schema}.sent(id text,actor text,order_id int)`);
        const run = sdk.run("orders", "Notify the customer");
        const [review] = (await run.result).waits;
        await blockTable(pool, schema + ".sdk_waits", async () => {
            await expect.poll(() => warnings, { timeout: 10000 }).toContain("Wait expiry failed");
        });
        await expect
            .poll(async () => (await sdk.runs.get(run.id))?.status, { timeout: 10000 })
            .toBe("done");
        expect((await sdk.waits.list({ status: "expired" })).map((w) => w.id)).toEqual([
            review!.id,
        ]);
        expect((await sdk.runs.events(run.id)).filter((e) => e.type === "done")).toHaveLength(1);
        expect((await pool.query(`SELECT * FROM ${schema}.sent`)).rows).toEqual([]);
    } finally {
        await sdk.close();
        await store.close();
        await pool.end();
    }
});

it("keeps sweeping a real Temporal worker's outbox after a database lock timeout", async () => {
    const pool = new Pool({
        connectionString: process.env.TEST_DATABASE_URL,
        options: "-c lock_timeout=200ms",
    });
    const schema = fresh();
    const store = postgres({ pool, schema });
    const durable = temporal({
        address: TEST_TEMPORAL_ADDRESS,
        taskQueue: schema,
        recoverEvery: 250,
    });
    const assistant = agent({
        name: "support",
        instructions: "Help",
        model: scriptedModel(["Ready"]),
    });
    const warnings: string[] = [];
    const sent: string[] = [];
    const writer = createRuntime({
        agents: [assistant],
        store,
        scope: buyer,
        async deliver() {
            throw new Error("temporarily offline");
        },
    });
    try {
        const run = writer.run(assistant, "Help");
        expect((await run.result).status).toBe("done");
        await writer.close();
        expect(await store.outbox({ run: run.id })).toHaveLength(1);
        await pool.query(`UPDATE ${schema}.sdk_outbox SET next_at='infinity'`);
        const worker = createRuntime({
            agents: [assistant],
            store,
            durable,
            logger: {
                error() {},
                warn(_, message) {
                    warnings.push(message);
                },
            },
            async deliver(item) {
                if (item.type === "reply") sent.push(item.result.text);
            },
        });
        try {
            const host = await createWorker(worker);
            try {
                await host.worker.runUntil(async () => {
                    await blockTable(pool, schema + ".sdk_outbox", async () => {
                        await expect
                            .poll(() => warnings, { timeout: 10000 })
                            .toContain("Retrying deliveries failed");
                    });
                    await pool.query(`UPDATE ${schema}.sdk_outbox SET next_at=clock_timestamp()`);
                    await expect
                        .poll(async () => await store.outbox({ run: run.id }), { timeout: 10000 })
                        .toEqual([]);
                    expect(sent).toEqual(["Ready"]);
                });
            } finally {
                await host.close();
            }
        } finally {
            await worker.close();
        }
    } finally {
        await writer.close();
        await durable.close();
        await store.close();
        await pool.end();
    }
});
