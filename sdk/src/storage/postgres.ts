import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client, type Pool, type PoolClient, type QueryResultRow } from "pg";
import type { Actor, Scope, Usage } from "../core/engine.ts";
import { AgentkitError } from "../core/errors.ts";
import { jsonText, toJson } from "../core/json.ts";
import type { FileRef, Place } from "../channels/channel.ts";
import {
    EVENT_PAGE,
    MAX_RUN_PAGE,
    OUTBOX_PAGE,
    RUN_PAGE,
    SETTLED_PAGE,
    SHARED,
    pageSize,
    settled,
    statusOf,
    totals,
    type Memory,
    type Notice,
    type WaitRow,
    type RunId,
    type Result,
    type RunEvent,
    type RunRecord,
    type RunRow,
    type RunStatus,
    type Store,
    type ThreadInfo,
    type ThreadMessage,
    type Unfinished,
    type Wait,
} from "./store.ts";

type Tables = Record<
    | "runs"
    | "events"
    | "waits"
    | "outbox"
    | "notices"
    | "threads"
    | "messages"
    | "memories"
    | "data"
    | "locks"
    | "alive",
    string
>;
type Migration = {
    version: number;
    name: string;
    up(c: PoolClient, t: Tables, schema: string): Promise<void>;
};

// Ordered steps: each runs once, in a transaction, and is recorded in sdk_migrations.
const MIGRATIONS: Migration[] = [
    {
        version: 1,
        name: "tables for runs, events, waits, threads, messages, memories, locks",
        async up(c, t) {
            await c.query(`CREATE TABLE ${t.data}(
                    workspace text NOT NULL, actor text NOT NULL, key text NOT NULL, value jsonb NOT NULL,
                    PRIMARY KEY (workspace,actor,key)
                );
                CREATE TABLE ${t.runs}(
                    id uuid PRIMARY KEY, workspace text NOT NULL, actor text NOT NULL,
                    agent text NOT NULL, thread text, created timestamptz NOT NULL,
                    status text NOT NULL, result jsonb, usage jsonb NOT NULL,
                    cost double precision NOT NULL, meta jsonb NOT NULL,
                    version integer NOT NULL, record jsonb NOT NULL
                );
                CREATE INDEX sdk_runs_actor ON ${t.runs}(workspace,actor,created DESC,id DESC);
                CREATE INDEX sdk_runs_workspace ON ${t.runs}(workspace,created DESC,id DESC);
                CREATE INDEX sdk_runs_thread ON ${t.runs}(workspace,thread,created DESC,id DESC)
                    WHERE thread IS NOT NULL;
                CREATE INDEX sdk_runs_unfinished ON ${t.runs}(created)
                    WHERE status IN ('running','waiting');
                CREATE TABLE ${t.events}(
                    run uuid NOT NULL REFERENCES ${t.runs}(id) ON DELETE CASCADE,
                    seq integer NOT NULL, data jsonb NOT NULL, PRIMARY KEY (run,seq)
                );
                CREATE TABLE ${t.waits}(
                    id uuid PRIMARY KEY, run uuid NOT NULL REFERENCES ${t.runs}(id) ON DELETE CASCADE,
                    workspace text NOT NULL, pos integer NOT NULL, data jsonb NOT NULL
                );
                CREATE INDEX sdk_waits_workspace ON ${t.waits}(workspace);
                CREATE INDEX sdk_waits_run ON ${t.waits}(run);
                CREATE TABLE ${t.threads}(
                    workspace text NOT NULL, owner text NOT NULL, id text NOT NULL,
                    seq bigserial NOT NULL, audience text NOT NULL,
                    participants text[] NOT NULL DEFAULT '{}', holder text, handed_off text,
                    PRIMARY KEY (workspace,owner,id)
                );
                CREATE TABLE ${t.messages}(
                    workspace text NOT NULL, owner text NOT NULL, thread text NOT NULL,
                    id text NOT NULL, seq bigserial NOT NULL, role text NOT NULL,
                    author text NOT NULL, body text NOT NULL, run text, at text NOT NULL,
                    PRIMARY KEY (workspace,owner,thread,id)
                );
                CREATE INDEX sdk_messages_order ON ${t.messages}(workspace,owner,thread,seq);
                CREATE INDEX sdk_messages_author ON ${t.messages}(workspace,author) WHERE owner='';
                CREATE TABLE ${t.memories}(
                    workspace text NOT NULL, bucket text NOT NULL, id text NOT NULL,
                    seq bigserial NOT NULL, per text NOT NULL, owner text NOT NULL,
                    author text NOT NULL, body text NOT NULL, importance double precision NOT NULL,
                    updated text NOT NULL, PRIMARY KEY (workspace,bucket,id)
                );
                CREATE INDEX sdk_memories_author ON ${t.memories}(workspace,author) WHERE bucket='';
                CREATE TABLE ${t.locks}(
                    key text NOT NULL, ticket bigserial NOT NULL, expires timestamptz NOT NULL,
                    PRIMARY KEY (key,ticket)
                );
                CREATE TABLE ${t.alive}(id text PRIMARY KEY, at bigint NOT NULL);`);
        },
    },
    {
        version: 2,
        name: "settled waits and the delivery outbox",
        async up(c, t) {
            await c.query(`CREATE INDEX sdk_waits_open ON ${t.waits}(workspace)
                    WHERE data->>'status'='open';
                CREATE TABLE ${t.outbox}(
                    run uuid NOT NULL REFERENCES ${t.runs}(id) ON DELETE CASCADE,
                    seq integer NOT NULL, created timestamptz NOT NULL DEFAULT clock_timestamp(),
                    PRIMARY KEY (run,seq)
                );
                CREATE INDEX sdk_outbox_created ON ${t.outbox}(created);`);
        },
    },
    {
        version: 3,
        name: "delivery attempts, backoff, dead entries and channel notices",
        async up(c, t, schema) {
            await c.query(`ALTER TABLE ${t.outbox}
                    ADD COLUMN attempts integer NOT NULL DEFAULT 0,
                    ADD COLUMN next_at timestamptz NOT NULL DEFAULT '-infinity',
                    ADD COLUMN error text,
                    ADD COLUMN dead boolean NOT NULL DEFAULT false;
                DROP INDEX IF EXISTS "${schema}".sdk_outbox_created;
                CREATE INDEX sdk_outbox_due ON ${t.outbox}(run,seq) WHERE NOT dead;
                CREATE TABLE ${t.notices}(
                    id text PRIMARY KEY, workspace text NOT NULL, actor text NOT NULL,
                    app text NOT NULL, data jsonb NOT NULL,
                    created timestamptz NOT NULL DEFAULT clock_timestamp(),
                    attempts integer NOT NULL DEFAULT 0,
                    next_at timestamptz NOT NULL DEFAULT '-infinity',
                    error text, dead boolean NOT NULL DEFAULT false
                );
                CREATE INDEX sdk_notices_actor ON ${t.notices}(workspace,actor);`);
        },
    },
    {
        version: 4,
        name: "thread channels and places, and files on messages",
        async up(c, t) {
            await c.query(`ALTER TABLE ${t.threads} ADD COLUMN channel text, ADD COLUMN place jsonb;
                ALTER TABLE ${t.messages} ADD COLUMN files jsonb;`);
        },
    },
];
const LATEST = MIGRATIONS.at(-1)?.version ?? 0;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);
// One channel for every store; payloads start with the schema, so stores sharing a database
// ignore each other's notices.
const CHANNEL = "agentkit_sdk";
// A lock holder renews its ticket every third of the TTL; a ticket not renewed for the TTL is
// dropped, and a holder that couldn't renew for two thirds of it stops.
const TTL = 30_000;
const LISTEN_RETRY = 1_000;
// Waiting for a lock re-checks this often even with no notice, in case one was missed.
const LOCK_POLL = 1_000;

// A blocked pool or SQL query may outlive the caller. Never admit late work.
async function withLockDeadline<T>(
    key: string,
    timeout: number,
    signal: AbortSignal | undefined,
    work: (waiting: AbortSignal, check: () => void, acquired: () => void) => Promise<T>,
) {
    const deadline = performance.now() + timeout;
    const controller = new AbortController();
    const waiting = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    const expire = () =>
        controller.abort(
            new AgentkitError("unavailable", `Timed out waiting for "${key}" after ${timeout} ms`),
        );
    const check = () => {
        if (performance.now() >= deadline) expire();
        waiting.throwIfAborted();
    };
    const stopped = Promise.withResolvers<never>();
    const reject = () => stopped.reject(waiting.reason);
    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
        const left = deadline - performance.now();
        if (left <= 0) return expire();
        timer = setTimeout(arm, Math.min(Math.ceil(left), 2147483647)).unref();
    };
    const acquired = () => {
        clearTimeout(timer);
        waiting.removeEventListener("abort", reject);
    };
    check();
    waiting.addEventListener("abort", reject, { once: true });
    arm();
    try {
        return await Promise.race([work(waiting, check, acquired), stopped.promise]);
    } finally {
        acquired();
    }
}

type RunColumns = {
    id: RunId;
    workspace: string;
    actor: string;
    agent: string;
    thread: string | null;
    created: Date;
    status: RunStatus;
    result: Result | null;
    usage: Usage;
    cost: number;
};
type MessageColumns = {
    id: string;
    role: ThreadMessage["role"];
    author: string;
    body: string;
    files: FileRef[] | null;
    run: RunId | null;
    at: string;
};
type MemoryColumns = Omit<Memory, "text"> & { body: string };
type ThreadColumns = {
    id: string;
    audience: ThreadInfo["audience"];
    participants: string[];
    holder: string | null;
    handed_off: string | null;
    channel: string | null;
    place: Place | null;
};
const THREAD_COLUMNS = "id,audience,participants,holder,handed_off,channel,place";
type WaitColumns = {
    app: string | null;
    data: Wait;
    actor: string;
    thread: string | null;
    created: Date;
};
const waitRow = (workspace: string, row: WaitColumns): WaitRow => ({
    wait: row.data,
    ...(row.app ? { app: row.app } : {}),
    scope: { workspace, user: row.actor },
    created: row.created.toISOString(),
    ...(row.thread === null ? {} : { thread: row.thread }),
});
const RUN_COLUMNS = "id,workspace,actor,agent,thread,created,status,result,usage,cost";
function runRow(c: RunColumns): RunRow {
    return {
        id: c.id,
        scope: { workspace: c.workspace, user: c.actor },
        agent: c.agent,
        ...(c.thread === null ? {} : { thread: c.thread }),
        created: c.created.toISOString(),
        status: c.status,
        ...(c.result ? { result: c.result } : {}),
        usage: c.usage,
        cost: c.cost,
    };
}
const messageOf = (m: MessageColumns): ThreadMessage => ({
    id: m.id,
    role: m.role,
    author: m.author,
    text: m.body,
    ...(m.files === null ? {} : { files: m.files }),
    ...(m.run === null ? {} : { run: m.run }),
    at: m.at,
});
const memoryOf = ({ body, ...m }: MemoryColumns): Memory => ({
    id: m.id,
    per: m.per,
    owner: m.owner,
    author: m.author,
    text: body,
    importance: m.importance,
    updated: m.updated,
});
const threadOf = (t: ThreadColumns): ThreadInfo => ({
    id: t.id,
    audience: t.audience,
    participants: t.participants,
    ...(t.holder === null ? {} : { holder: t.holder }),
    ...(t.handed_off === null ? {} : { handedOff: t.handed_off }),
    ...(t.channel === null ? {} : { channel: t.channel }),
    ...(t.place === null ? {} : { place: t.place }),
});
const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 32);

export type PostgresOptions = {
    pool: Pool;
    schema?: string;
    // Apply pending migrations on first use (default), or only check that none are pending.
    migrate?: boolean;
    // How long `serial` waits for its turn before giving up, in ms. Default 15 minutes.
    lockTimeout?: number;
    // How long a lock outlives a holder that stopped renewing it, in ms. Default 30 seconds.
    lockTtl?: number;
};
export function postgres({
    pool,
    schema = "agentkit",
    migrate: auto = true,
    lockTimeout = 15 * 60_000,
    lockTtl = TTL,
}: PostgresOptions): Store & {
    migrate(): Promise<void>;
    // Ends the shared listener connection. The pool stays open.
    close(): Promise<void>;
} {
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema))
        throw new AgentkitError("invalid_config", "Invalid schema");
    if (!Number.isSafeInteger(lockTimeout) || lockTimeout < 1)
        throw new AgentkitError("invalid_config", "lockTimeout must be a positive number of ms");
    if (!Number.isSafeInteger(lockTtl) || lockTtl < 30)
        throw new AgentkitError("invalid_config", "lockTtl must be at least 30 ms");
    const name = (table: string) => `"${schema}".sdk_${table}`;
    const t: Tables = {
        runs: name("runs"),
        events: name("events"),
        waits: name("waits"),
        outbox: name("outbox"),
        notices: name("notices"),
        threads: name("threads"),
        messages: name("messages"),
        memories: name("memories"),
        data: name("data"),
        locks: name("locks"),
        alive: name("instances"),
    };
    const migrations = name("migrations");

    const ownership = new AsyncLocalStorage<
        { lock: string; ticket: string; signal: AbortSignal; released: boolean }[]
    >();
    async function transaction<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
        const c = await pool.connect();
        let broken: Error | undefined;
        try {
            await c.query("BEGIN");
            const value = await fn(c);
            // A delayed transaction must still own every enclosing lease when it commits.
            for (const lease of ownership.getStore() ?? []) {
                lease.signal.throwIfAborted();
                // Accepted runs can outlive the batch that started them. Only a
                // lost lease invalidates subsequent work after the holder returns.
                if (lease.released) continue;
                const valid = await c.query(
                    `SELECT 1 FROM ${t.locks}
                    WHERE key=$1 AND ticket=$2 AND expires > clock_timestamp() FOR SHARE`,
                    [lease.lock, lease.ticket],
                );
                if (!valid.rowCount && !lease.released)
                    throw new AgentkitError("unavailable", "Lost the lock before commit");
                lease.signal.throwIfAborted();
            }
            await c.query("COMMIT");
            return value;
        } catch (error) {
            await c.query("ROLLBACK").catch((rollback: unknown) => {
                broken = rollback instanceof Error ? rollback : new Error("Rollback failed");
            });
            throw error;
        } finally {
            c.release(broken);
        }
    }
    // The lock is held by the session, taken before the transaction starts, so a second
    // migrator's transaction begins after the first one committed and sees what it created.
    async function migrate() {
        const c = await pool.connect();
        const key = ["agentkit-migrate:" + schema];
        let broken: Error | undefined;
        try {
            await c.query("SELECT pg_advisory_lock(hashtextextended($1,0))", key);
            try {
                await c.query("BEGIN");
                await c.query(`CREATE SCHEMA IF NOT EXISTS "${schema}";
                    CREATE TABLE IF NOT EXISTS ${migrations}(
                        version integer PRIMARY KEY, name text NOT NULL,
                        applied timestamptz NOT NULL DEFAULT now()
                    )`);
                const current = await version(c);
                for (const m of MIGRATIONS) {
                    if (m.version <= current) continue;
                    await m.up(c, t, schema);
                    await c.query(`INSERT INTO ${migrations}(version,name) VALUES ($1,$2)`, [
                        m.version,
                        m.name,
                    ]);
                }
                await c.query("COMMIT");
            } catch (error) {
                await c.query("ROLLBACK").catch((rollback: unknown) => {
                    broken = rollback instanceof Error ? rollback : new Error("Rollback failed");
                });
                throw error;
            } finally {
                await c
                    .query("SELECT pg_advisory_unlock(hashtextextended($1,0))", key)
                    .catch((unlock: unknown) => {
                        broken ??= unlock instanceof Error ? unlock : new Error("Unlock failed");
                    });
            }
        } finally {
            c.release(broken);
        }
    }
    async function version(c: Pool | PoolClient) {
        const { rows } = await c.query<{ v: number | null }>(
            `SELECT max(version) AS v FROM ${migrations}`,
        );
        const v = rows[0]?.v ?? 0;
        if (v > LATEST)
            throw new AgentkitError(
                "invalid_config",
                `Schema "${schema}" is at version ${v}, newer than this SDK knows (${LATEST})`,
            );
        return v;
    }
    let readiness: Promise<void> | undefined;
    function ready() {
        readiness ??= (async () => {
            if (auto) return migrate();
            const exists = await pool.query<{ t: string | null }>(`SELECT to_regclass($1) AS t`, [
                migrations,
            ]);
            const v = exists.rows[0]?.t ? await version(pool) : 0;
            if (v < LATEST)
                throw new AgentkitError(
                    "invalid_config",
                    `Schema "${schema}" is at version ${v}; run store.migrate() to reach ${LATEST}`,
                );
        })().catch((error: unknown) => {
            readiness = undefined;
            throw error;
        });
        return readiness;
    }
    async function query<R extends QueryResultRow>(text: string, values: unknown[] = []) {
        await ready();
        return pool.query<R>(text, values);
    }

    // One listening connection per store, shared by every watcher.
    const topics = new Map<string, Set<() => void>>();
    let listener: Client | undefined;
    let connecting: Promise<void> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const prefix = schema + "|";
    function fire(topic?: string) {
        for (const [key, fns] of topics)
            if (topic === undefined || key === topic) for (const fn of fns) fn();
    }
    function dropped(client: Client) {
        if (listener !== client) return;
        listener = undefined;
        client.end().catch(() => undefined);
        // Whatever arrived while the connection was down is read again by the watchers.
        fire();
        if (topics.size && !retry)
            retry = setTimeout(() => {
                retry = undefined;
                listen();
            }, LISTEN_RETRY).unref();
    }
    function listen() {
        if (listener || connecting || !topics.size) return;
        const client = new Client(pool.options);
        client.on("error", () => dropped(client));
        client.on("end", () => dropped(client));
        client.on("notification", (n) => {
            if (n.payload?.startsWith(prefix)) fire(n.payload.slice(prefix.length));
        });
        listener = client;
        connecting = (async () => {
            await client.connect();
            await client.query(`LISTEN ${CHANNEL}`);
            if (!topics.size) await client.end();
            // Anything saved before the listener was ready is read again by the watchers.
            else fire();
        })()
            .catch(() => dropped(client))
            .finally(() => {
                connecting = undefined;
            });
    }
    function subscribe(topic: string, fn: () => void) {
        const fns = topics.get(topic) ?? new Set();
        topics.set(topic, fns);
        const once = () => fn();
        fns.add(once);
        listen();
        return () => {
            fns.delete(once);
            if (!fns.size) topics.delete(topic);
            if (!topics.size && listener && !connecting) {
                const client = listener;
                listener = undefined;
                client.end().catch(() => undefined);
            }
        };
    }
    const notice = (topic: string) => [CHANNEL, prefix + topic];

    function scoped(alias: string, scope: Scope, values: unknown[]) {
        values.push(scope.workspace);
        let where = `${alias}workspace=$${values.length}`;
        if (scope.user !== undefined) {
            values.push(scope.user);
            where += ` AND ${alias}actor=$${values.length}`;
        }
        return where;
    }
    const empty = (): Usage & { cost: number } => ({
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
    });

    return {
        migrate,
        async close() {
            topics.clear();
            clearTimeout(retry);
            await connecting;
            const client = listener;
            listener = undefined;
            await client?.end().catch(() => undefined);
        },
        async get(scope, id) {
            if (!isUuid(id)) return undefined;
            const values: unknown[] = [id];
            const { rows } = await query<{ record: RunRecord }>(
                `SELECT record FROM ${t.runs} WHERE id=$1 AND ${scoped("", scope, values)}`,
                values,
            );
            return rows[0]?.record;
        },
        async list(scope, filter = {}) {
            const limit = pageSize(filter.limit, RUN_PAGE, MAX_RUN_PAGE);
            const values: unknown[] = [];
            let where = scoped("", scope, values);
            if (filter.app !== undefined) {
                values.push(filter.app);
                where += ` AND coalesce(meta->>'app','')=$${values.length}`;
            }
            for (const [column, value] of [
                ["thread", filter.thread],
                ["agent", filter.agent],
                ["status", filter.status],
            ] as const)
                if (value !== undefined) {
                    values.push(value);
                    where += ` AND ${column}=$${values.length}`;
                }
            if (filter.before !== undefined) {
                if (!isUuid(filter.before)) return [];
                const cursorValues: unknown[] = [filter.before];
                const cursor = await query<{ created: Date; id: string }>(
                    `SELECT created,id FROM ${t.runs} WHERE id=$1 AND ${scoped("", scope, cursorValues)}`,
                    cursorValues,
                );
                const row = cursor.rows[0];
                if (!row) return [];
                values.push(row.created, row.id);
                where += ` AND (created,id) < ($${values.length - 1},$${values.length})`;
            }
            values.push(limit);
            const { rows } = await query<RunColumns>(
                `SELECT ${RUN_COLUMNS} FROM ${t.runs} WHERE ${where}
                ORDER BY created DESC, id DESC LIMIT $${values.length}`,
                values,
            );
            return rows.map(runRow);
        },
        async save(r, events = [], deliver) {
            const spent = totals(r);
            const record = jsonText({ ...r, version: r.version + 1 }, "Run record");
            const added = events.map((e) => jsonText(e, "Run event"));
            const meta = JSON.stringify({
                ...(r.app ? { app: r.app } : {}),
                ...(r.owner ? { owner: r.owner } : {}),
                ...(r.queued ? { queued: r.queued } : {}),
                ...(r.timer ? { timer: r.timer } : {}),
            });
            const values = [
                r.id,
                r.scope.workspace,
                r.scope.user,
                statusOf(r),
                r.result ? jsonText(r.result, "Run result") : null,
                JSON.stringify(spent.usage),
                spent.cost,
                meta,
                record,
            ];
            await ready();
            return transaction(async (c) => {
                const written =
                    r.version === 0
                        ? await c.query(
                              `INSERT INTO ${t.runs}(id,workspace,actor,status,result,usage,cost,meta,
                                record,agent,thread,created,version)
                            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,1) ON CONFLICT DO NOTHING`,
                              [...values, r.agent, r.thread ?? null, r.created],
                          )
                        : await c.query(
                              `UPDATE ${t.runs} SET status=$4, result=$5, usage=$6, cost=$7, meta=$8,
                                record=$9, agent=$10, version=version+1
                            WHERE id=$1 AND workspace=$2 AND actor=$3 AND version=$11`,
                              [...values, r.agent, r.version],
                          );
                // Nothing was written, so there is nothing to undo.
                if (written.rowCount !== 1) return false;
                // Open waits the record no longer holds are gone; settled ones stay, so a late
                // answer can say who answered.
                if (r.version)
                    await c.query(
                        `DELETE FROM ${t.waits} WHERE run=$1 AND data->>'status'='open'`,
                        [r.id],
                    );
                if (r.waits.length)
                    await c.query(
                        `INSERT INTO ${t.waits}(id,run,workspace,pos,data)
                        SELECT w.id, $1, $2, w.pos, w.data
                        FROM unnest($3::uuid[], $4::int[], $5::jsonb[]) AS w(id,pos,data)
                        ON CONFLICT (id) DO UPDATE SET pos=excluded.pos, data=excluded.data`,
                        [
                            r.id,
                            r.scope.workspace,
                            r.waits.map((w) => w.id),
                            r.waits.map((_, i) => i),
                            r.waits.map((w) => jsonText(w, "Wait")),
                        ],
                    );
                if (deliver?.length)
                    await c.query(
                        `INSERT INTO ${t.outbox}(run,seq) SELECT $1, unnest($2::int[])
                        ON CONFLICT DO NOTHING`,
                        [r.id, deliver],
                    );
                if (added.length) {
                    await c.query(
                        `INSERT INTO ${t.events}(run,seq,data)
                        SELECT $1, e.seq, e.data FROM unnest($2::int[], $3::jsonb[]) AS e(seq,data)`,
                        [r.id, events.map((e) => e.seq), added],
                    );
                    await c.query("SELECT pg_notify($1,$2)", notice("e:" + r.id));
                }
                return true;
            });
        },
        async usage(scope, filter = {}) {
            const values: unknown[] = [];
            let where = scoped("", scope, values);
            if (filter.app !== undefined) {
                values.push(filter.app);
                where += ` AND coalesce(meta->>'app','')=$${values.length}`;
            }
            if (filter.agent) {
                values.push(filter.agent);
                where += ` AND agent=$${values.length}`;
            }
            if (filter.from) {
                values.push(filter.from);
                where += ` AND created>=$${values.length}`;
            }
            if (filter.to) {
                values.push(filter.to);
                where += ` AND created<$${values.length}`;
            }
            const { rows } = await query<Record<keyof ReturnType<typeof empty>, string | null>>(
                `SELECT sum((usage->>'input')::numeric) AS input,
                    sum((usage->>'output')::numeric) AS output,
                    sum(coalesce((usage->>'cacheRead')::numeric,0)) AS "cacheRead",
                    sum(coalesce((usage->>'cacheWrite')::numeric,0)) AS "cacheWrite",
                    sum((usage->>'reasoning')::numeric) AS reasoning,
                    sum(cost) AS cost
                FROM ${t.runs} WHERE ${where}`,
                values,
            );
            const total = empty();
            if (Number(rows[0]?.reasoning)) total.reasoning = Number(rows[0]?.reasoning);
            for (const key of Object.keys(total) as (keyof typeof total)[])
                total[key] = Number(rows[0]?.[key] ?? 0);
            return total;
        },
        async waits(workspace, filter = {}) {
            const { id, status = "open" } = filter;
            if (id !== undefined && !isUuid(id)) return [];
            const values: unknown[] = [workspace, status, filter.app ?? null];
            let where = "";
            if (id !== undefined) where += ` AND w.id=$${values.push(id)}`;
            if (status !== "open" && filter.thread !== undefined)
                where += ` AND r.thread=$${values.push(filter.thread)}`;
            if (status !== "open" && filter.kind !== undefined)
                where += ` AND w.data->>'kind'=$${values.push(filter.kind)}`;
            if (status !== "open" && filter.actor !== undefined)
                where += ` AND (r.actor=$${values.push(filter.actor)} OR w.data->>'approvers' IS NOT NULL)`;
            if (status !== "open" && filter.before) {
                const { created, run, id } = filter.before;
                where += ` AND (r.created,r.id,w.id) < ($${values.push(created)},$${values.push(run)},$${values.push(id)})`;
            }
            const tie = status === "open" ? "w.pos" : "w.id";
            const { rows } = await query<WaitColumns>(
                `SELECT * FROM (SELECT w.data, r.meta->>'app' AS app, r.actor, r.thread, r.created, r.id AS run, ${tie} AS tie
                    FROM ${t.waits} w JOIN ${t.runs} r ON r.id=w.run
                    WHERE w.workspace=$1 AND w.data->>'status'=$2
                        AND ($3::text IS NULL OR coalesce(r.meta->>'app','')=$3)${where}
                    ORDER BY r.created DESC, r.id DESC, tie DESC
                    ${status === "open" ? "" : `LIMIT ${SETTLED_PAGE}`}) x
                ORDER BY created, run, tie`,
                values,
            );
            return rows.map((row) => waitRow(workspace, row));
        },
        async wait(workspace, id) {
            if (!isUuid(id)) return undefined;
            const { rows } = await query<WaitColumns>(
                `SELECT w.data, r.meta->>'app' AS app, r.actor, r.thread, r.created FROM ${t.waits} w
                JOIN ${t.runs} r ON r.id=w.run WHERE w.workspace=$1 AND w.id=$2`,
                [workspace, id],
            );
            return rows[0] && waitRow(workspace, rows[0]);
        },
        async outbox(filter = {}) {
            const { run, thread, app, after } = filter;
            if ((run !== undefined && !isUuid(run)) || (after && !isUuid(after.run))) return [];
            const values: unknown[] = [];
            let where =
                run === undefined && thread === undefined
                    ? "NOT o.dead AND o.next_at <= clock_timestamp()"
                    : "NOT o.dead";
            if (thread !== undefined) {
                values.push(thread);
                where += ` AND r.thread=$${values.length}`;
            }
            if (filter.owner) {
                values.push(filter.owner.workspace, filter.owner.user);
                where += ` AND r.workspace=$${values.length - 1} AND (CASE WHEN r.record->>'audience'='shared' THEN '' ELSE r.actor END)=$${values.length}`;
            }
            if (run !== undefined) {
                values.push(run);
                where += ` AND o.run=$${values.length}`;
            }
            if (app !== undefined) {
                values.push(app);
                where += ` AND coalesce(r.meta->>'app','')=$${values.length}`;
            }
            if (after) {
                values.push(after.run, after.seq);
                where += ` AND (o.run,o.seq) > ($${values.length - 1}::uuid,$${values.length})`;
            }
            const { rows } = await query<{
                run: RunId;
                seq: number;
                attempts: number;
                workspace: string;
                actor: string;
                due: boolean;
                created: Date;
            }>(
                `SELECT o.run, o.seq, o.attempts, r.workspace, r.actor, r.created,
                o.next_at <= clock_timestamp() AS due FROM ${t.outbox} o
                JOIN ${t.runs} r ON r.id=o.run WHERE ${where}
                ORDER BY o.run, o.seq LIMIT ${OUTBOX_PAGE}`,
                values,
            );
            return rows.map((row) => ({
                run: row.run,
                seq: row.seq,
                scope: { workspace: row.workspace, user: row.actor },
                attempts: row.attempts,
                due: row.due,
                created: row.created.toISOString(),
            }));
        },
        async delivered(run, seq) {
            if (!isUuid(run)) return;
            await query(`DELETE FROM ${t.outbox} WHERE run=$1 AND seq=$2`, [run, seq]);
        },
        async undelivered(run, seq, failure) {
            if (!isUuid(run)) return;
            await query(
                `UPDATE ${t.outbox} SET attempts=attempts+(CASE WHEN $5 THEN 0 ELSE 1 END),
                    error=$3, dead=$4::timestamptz IS NULL,
                    next_at=coalesce($4::timestamptz,next_at)
                WHERE run=$1 AND seq=$2`,
                [run, seq, failure.error.slice(0, 2000), failure.retry ?? null, !!failure.hold],
            );
        },
        async enqueue(n) {
            const data = jsonText(n, "Notice");
            await query(
                `INSERT INTO ${t.notices}(id,workspace,actor,app,data) VALUES ($1,$2,$3,$4,$5)
                ON CONFLICT DO NOTHING`,
                [n.id, n.scope.workspace, n.scope.user, n.app ?? "", data],
            );
        },
        async notices(filter = {}) {
            const values: unknown[] = [];
            let where = "NOT dead AND next_at <= clock_timestamp()";
            for (const [column, op, value] of [
                ["id", "=", filter.id],
                ["app", "=", filter.app],
                ["id", ">", filter.after],
            ] as const)
                if (value !== undefined) {
                    values.push(value);
                    where += ` AND ${column}${op}$${values.length}`;
                }
            const { rows } = await query<{ data: Notice; attempts: number }>(
                `SELECT data, attempts FROM ${t.notices} WHERE ${where}
                ORDER BY id LIMIT ${OUTBOX_PAGE}`,
                values,
            );
            return rows.map((row) => ({ ...row.data, attempts: row.attempts }));
        },
        async noticed(id, failure) {
            if (!failure) {
                await query(`DELETE FROM ${t.notices} WHERE id=$1`, [id]);
                return;
            }
            await query(
                `UPDATE ${t.notices} SET attempts=attempts+1, error=$2,
                    dead=$3::timestamptz IS NULL, next_at=coalesce($3::timestamptz,next_at)
                WHERE id=$1`,
                [id, failure.error.slice(0, 2000), failure.retry ?? null],
            );
        },
        async unfinished() {
            const { rows } = await query<{
                id: RunId;
                workspace: string;
                actor: string;
                agent: string;
                status: RunStatus;
                meta: Pick<Unfinished, "app" | "owner" | "queued" | "timer">;
                waits: Wait[];
            }>(
                `SELECT r.id, r.workspace, r.actor, r.agent, r.status, r.meta,
                    coalesce((SELECT jsonb_agg(w.data ORDER BY w.pos) FROM ${t.waits} w
                        WHERE w.run=r.id AND w.data->>'status'='open'), '[]') AS waits
                FROM ${t.runs} r WHERE r.status IN ('running','waiting') ORDER BY r.created, r.id`,
            );
            return rows.map((row) => ({
                id: row.id,
                scope: { workspace: row.workspace, user: row.actor },
                agent: row.agent,
                status: row.status,
                waits: row.waits,
                ...row.meta,
            }));
        },
        async events(scope, run, options = {}) {
            const limit = pageSize(options.limit, EVENT_PAGE, EVENT_PAGE);
            if (!isUuid(run)) return [];
            const values: unknown[] = [run, options.after ?? 0, limit];
            const { rows } = await query<{ data: RunEvent }>(
                `SELECT e.data FROM ${t.events} e JOIN ${t.runs} r ON r.id=e.run
                WHERE e.run=$1 AND e.seq>$2 AND ${scoped("r.", scope, values)}
                ORDER BY e.seq LIMIT $3`,
                values,
            );
            return rows.map((row) => row.data);
        },
        watch(run, fn) {
            return subscribe("e:" + run, fn);
        },
        async redact(scope, run, events) {
            if (!isUuid(run) || !events.length) return;
            await query(
                `WITH changed AS (
                    UPDATE ${t.events} e SET data=v.data
                    FROM unnest($2::int[], $3::jsonb[]) AS v(seq,data), ${t.runs} r
                    WHERE e.run=$1 AND e.seq=v.seq AND r.id=e.run AND r.workspace=$4 AND r.actor=$5
                    RETURNING e.data, r.thread, r.actor
                ), reviews AS (
                    UPDATE ${t.waits} w SET data=jsonb_set(w.data,'{input}',c.data->'wait'->'input')
                    FROM changed c
                    WHERE w.run=$1 AND w.id::text=c.data->'wait'->>'id'
                        AND c.data->>'type'='wait' AND c.data->'wait'->>'review'='output'
                        AND w.data->>'status'=c.data->'wait'->>'status' AND w.data->>'status'<>'open'
                )
                UPDATE ${t.messages} m SET body=c.data->'result'->>'text' FROM changed c
                WHERE m.workspace=$4 AND m.owner IN ('',c.actor) AND m.thread=c.thread
                    AND m.role='assistant' AND m.run=$1::uuid::text AND c.data->>'type'='done'
                    AND NOT (c.data ? 'parent') AND c.data->'result'->>'text' <> ''`,
                [
                    run,
                    events.map((e) => e.seq),
                    events.map((e) => jsonText(e, "Run event")),
                    scope.workspace,
                    scope.user,
                ],
            );
        },
        async resumeThread(owner, id, team) {
            const result = await query(
                `UPDATE ${t.threads} SET handed_off=NULL WHERE workspace=$1 AND owner=$2 AND id=$3 AND handed_off=$4 RETURNING id`,
                [owner.workspace, owner.user, id, team],
            );
            return result.rows.length === 1;
        },
        async thread(owner, id) {
            const { rows } = await query<ThreadColumns>(
                `SELECT ${THREAD_COLUMNS} FROM ${t.threads}
                WHERE workspace=$1 AND owner=$2 AND id=$3`,
                [owner.workspace, owner.user, id],
            );
            return rows[0] && threadOf(rows[0]);
        },
        async threads(owner) {
            const { rows } = await query<ThreadColumns>(
                `SELECT ${THREAD_COLUMNS} FROM ${t.threads}
                WHERE workspace=$1 AND owner=$2 ORDER BY seq`,
                [owner.workspace, owner.user],
            );
            return rows.map(threadOf);
        },
        async open(scope, id, audience, home) {
            const owner = audience === "shared" ? SHARED : scope.user;
            await ready();
            return transaction(async (c) => {
                await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
                    JSON.stringify([schema, "thread", scope.workspace, id]),
                ]);
                const existing = await c.query<{ audience: string }>(
                    `SELECT audience FROM ${t.threads}
                    WHERE workspace=$1 AND id=$2 AND owner IN ($3,'')
                    ORDER BY (owner=$3) DESC LIMIT 1`,
                    [scope.workspace, id, scope.user],
                );
                if (existing.rows[0] && existing.rows[0].audience !== audience)
                    throw new AgentkitError("invalid_input", "Thread audience is fixed");
                const { rows } = await c.query<ThreadColumns>(
                    `INSERT INTO ${t.threads} AS t (workspace,owner,id,audience,participants,channel,place)
                    VALUES ($1,$2,$3,$4,ARRAY[$5::text],$6,$7)
                    ON CONFLICT (workspace,owner,id) DO UPDATE SET
                        participants = CASE WHEN $5 = ANY(t.participants) THEN t.participants
                            ELSE t.participants || $5::text END,
                        place = CASE WHEN t.channel IS NULL THEN $7 ELSE t.place END,
                        channel = coalesce(t.channel, $6)
                    RETURNING ${THREAD_COLUMNS}`,
                    [
                        scope.workspace,
                        owner,
                        id,
                        audience,
                        scope.user,
                        home.channel,
                        jsonText(home.place, "Thread place"),
                    ],
                );
                const row = rows[0];
                if (!row) throw new AgentkitError("internal", "Opening a thread returned no row");
                return threadOf(row);
            });
        },
        async append(scope, id, audience, message, handoff, previousId) {
            const entry = toJson(message, "Thread message");
            const owner = audience === "shared" ? SHARED : scope.user;
            const kind = handoff ? (handoff.person ? "person" : "agent") : null;
            await ready();
            return transaction(async (c) => {
                await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
                    JSON.stringify([schema, "thread", scope.workspace, id]),
                ]);
                const existing = await c.query<{ audience: string }>(
                    `SELECT audience FROM ${t.threads}
                    WHERE workspace=$1 AND id=$2 AND owner IN ($3,'')
                    ORDER BY (owner=$3) DESC LIMIT 1`,
                    [scope.workspace, id, scope.user],
                );
                if (existing.rows[0] && existing.rows[0].audience !== audience)
                    throw new AgentkitError("invalid_input", "Thread audience is fixed");
                await c.query(
                    `INSERT INTO ${t.threads} AS t (workspace,owner,id,audience,participants,holder,handed_off)
                    VALUES ($1,$2,$3,$4,ARRAY[$5::text],
                        CASE WHEN $6='agent' THEN $7 END, CASE WHEN $6='person' THEN $7 END)
                    ON CONFLICT (workspace,owner,id) DO UPDATE SET
                        participants = CASE WHEN $5 = ANY(t.participants) THEN t.participants
                            ELSE t.participants || $5::text END,
                        holder = CASE WHEN $6='agent' THEN $7 WHEN $6='person' THEN NULL
                            ELSE t.holder END,
                        handed_off = CASE WHEN $6='person' THEN $7 WHEN $6='agent' THEN NULL
                            ELSE t.handed_off END`,
                    [scope.workspace, owner, id, audience, scope.user, kind, handoff?.to ?? null],
                );
                if (previousId) {
                    const { rows } = await c.query<MessageColumns>(
                        `SELECT id,role,author,body,files,run,at FROM ${t.messages}
                        WHERE workspace=$1 AND owner=$2 AND thread=$3 AND id=$4 AND author=$5`,
                        [scope.workspace, owner, id, previousId, scope.user],
                    );
                    if (rows[0]) return messageOf(rows[0]);
                }
                const inserted = await c.query(
                    `INSERT INTO ${t.messages}(workspace,owner,thread,id,role,author,body,run,at,files)
                    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
                    [
                        scope.workspace,
                        owner,
                        id,
                        entry.id,
                        entry.role,
                        entry.author,
                        entry.text,
                        entry.run ?? null,
                        entry.at,
                        entry.files ? jsonText(entry.files, "Message files") : null,
                    ],
                );
                if (inserted.rowCount) return entry;
                const { rows } = await c.query<MessageColumns>(
                    `SELECT id,role,author,body,files,run,at FROM ${t.messages} WHERE workspace=$1 AND owner=$2 AND thread=$3 AND id=$4`,
                    [scope.workspace, owner, id, entry.id],
                );
                if (!rows[0]) throw new AgentkitError("conflict", "Message no longer exists");
                return messageOf(rows[0]);
            });
        },
        async messages(owner, thread, options = {}) {
            const values: unknown[] = [owner.workspace, owner.user, thread];
            let where = "workspace=$1 AND owner=$2 AND thread=$3";
            if (options.before !== undefined) {
                const cursor = await query<{ seq: string }>(
                    `SELECT seq FROM ${t.messages} WHERE ${where} AND id=$4`,
                    [...values, options.before],
                );
                if (!cursor.rows[0]) return [];
                values.push(cursor.rows[0].seq);
                where += ` AND seq<$4`;
            }
            const count = options.limit;
            if (count !== undefined && (!Number.isSafeInteger(count) || count < 0))
                throw new AgentkitError("invalid_input", "Invalid limit " + JSON.stringify(count));
            if (count !== undefined) values.push(count);
            const { rows } = await query<MessageColumns>(
                `SELECT * FROM (SELECT id,role,author,body,files,run,at,seq FROM ${t.messages}
                    WHERE ${where} ORDER BY seq DESC
                    ${count === undefined ? "" : `LIMIT $${values.length}`}) m ORDER BY seq`,
                values,
            );
            return rows.map(messageOf);
        },
        async memories(owner) {
            const { rows } = await query<MemoryColumns>(
                `SELECT id,per,owner,author,body,importance,updated FROM ${t.memories}
                WHERE workspace=$1 AND bucket=$2 ORDER BY seq`,
                [owner.workspace, owner.user],
            );
            return rows.map(memoryOf);
        },
        async remember(owner, memory) {
            const m = toJson(memory, "Memory");
            await query(
                `INSERT INTO ${t.memories}(workspace,bucket,id,per,owner,author,body,importance,updated)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
                [
                    owner.workspace,
                    owner.user,
                    m.id,
                    m.per,
                    m.owner,
                    m.author,
                    m.text,
                    m.importance,
                    m.updated,
                ],
            );
        },
        async revise(owner, id, change) {
            const values = [owner.workspace, owner.user, id];
            if (change === null)
                return (
                    (
                        await query(
                            `DELETE FROM ${t.memories} WHERE workspace=$1 AND bucket=$2 AND id=$3`,
                            values,
                        )
                    ).rowCount === 1
                );
            const next = toJson(change, "Memory");
            return (
                (
                    await query(
                        `UPDATE ${t.memories} SET body=$4, updated=$5
                        WHERE workspace=$1 AND bucket=$2 AND id=$3`,
                        [...values, next.text, next.updated],
                    )
                ).rowCount === 1
            );
        },
        async read<T>(scope: Actor, key: string) {
            const result = await query<{ value: T }>(
                `SELECT value FROM ${t.data} WHERE workspace=$1 AND actor=$2 AND key=$3`,
                [scope.workspace, scope.user, key],
            );
            return result.rows[0]?.value;
        },
        async update<T>(
            scope: Actor,
            key: string,
            change: (value: T | undefined) => T | undefined,
        ) {
            const args = [scope.workspace, scope.user, key];
            await ready();
            return transaction(async (c) => {
                await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
                    JSON.stringify([schema, ...args]),
                ]);
                const row = await c.query<{ value: T }>(
                    `SELECT value FROM ${t.data} WHERE workspace=$1 AND actor=$2 AND key=$3`,
                    args,
                );
                const changed = change(row.rows[0]?.value);
                const next = changed === undefined ? changed : toJson(changed, `Stored "${key}"`);
                if (next === undefined)
                    await c.query(
                        `DELETE FROM ${t.data} WHERE workspace=$1 AND actor=$2 AND key=$3`,
                        args,
                    );
                else
                    await c.query(
                        `INSERT INTO ${t.data} VALUES ($1,$2,$3,$4)
                        ON CONFLICT (workspace,actor,key) DO UPDATE SET value=excluded.value`,
                        [...args, JSON.stringify(next)],
                    );
                return next;
            });
        },
        // A queue of tickets in a table: the oldest live ticket holds the lock. Holders and
        // waiters renew their tickets, so a process that dies lets the queue move on after the
        // TTL, and no connection is held while waiting or working. A holder that can't renew in
        // time aborts the signal `fn` got, before the next waiter can take over.
        async serial(workspace, key, fn, options = {}) {
            const { signal } = options;
            return withLockDeadline(key, lockTimeout, signal, async (waiting, check, acquired) => {
                const lock = JSON.stringify([workspace, key]);
                const topic = "l:" + hash(lock);
                await ready();
                check();
                // Tickets for one key are taken one transaction at a time, so they commit in the
                // order of their numbers and a later ticket is never seen before an earlier one.
                let confirmed = performance.now();
                const ticket = await transaction(async (c) => {
                    check();
                    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
                        schema + "|lock|" + lock,
                    ]);
                    check();
                    confirmed = performance.now();
                    const { rows } = await c.query<{ ticket: string }>(
                        `INSERT INTO ${t.locks}(key,expires)
                    VALUES ($1, clock_timestamp() + $2 * interval '1 millisecond') RETURNING ticket`,
                        [lock, lockTtl],
                    );
                    check();
                    if (!rows[0])
                        throw new AgentkitError("unavailable", "No lock ticket was issued");
                    return rows[0].ticket;
                });
                const held = new AbortController();
                let renewing = false;
                const lease = { lock, ticket, signal: held.signal, released: false };
                const lost = (reason: string) => {
                    held.abort(
                        new AgentkitError("unavailable", `Lost the lock "${key}": ${reason}`),
                    );
                };
                // The pool may never give a renewal a connection. The last confirmed
                // request's start is a conservative lower bound for the database clock.
                const expired = () => performance.now() - confirmed >= lockTtl;
                const expire = () => lost("its ticket expired");
                let watchdog = setTimeout(
                    expire,
                    lockTtl - (performance.now() - confirmed),
                ).unref();
                const renewTicket = async () => {
                    if (lease.released || held.signal.aborted || renewing) return;
                    if (expired()) return expire();
                    renewing = true;
                    const sent = performance.now();
                    try {
                        const result = await pool.query(
                            `UPDATE ${t.locks}
                        SET expires=clock_timestamp() + $3 * interval '1 millisecond'
                        WHERE key=$1 AND ticket=$2 AND expires > clock_timestamp()`,
                            [lock, ticket, lockTtl],
                        );
                        if (lease.released || held.signal.aborted) return;
                        if (result.rowCount !== 1 || expired()) return expire();
                        confirmed = sent;
                        clearTimeout(watchdog);
                        watchdog = setTimeout(expire, lockTtl - (performance.now() - sent)).unref();
                    } catch {
                        if (!lease.released && expired()) lost("renewing it kept failing");
                    } finally {
                        renewing = false;
                    }
                };
                const renew = setInterval(
                    () => {
                        renewTicket().catch(expire);
                    },
                    Math.max(10, Math.floor(lockTtl / 3)),
                ).unref();
                const release = async () => {
                    lease.released = true;
                    clearInterval(renew);
                    clearTimeout(watchdog);
                    await pool
                        .query(
                            `WITH gone AS (DELETE FROM ${t.locks}
                            WHERE key=$1 AND (ticket=$2 OR expires < clock_timestamp()))
                        SELECT pg_notify($3,$4)`,
                            [lock, ticket, ...notice(topic)],
                        )
                        .catch(() => undefined);
                };
                try {
                    check();
                    let wake = Promise.withResolvers<void>();
                    const stop = subscribe(topic, () => wake.resolve());
                    try {
                        for (;;) {
                            const head = pool.query<{ head: string | null; mine: boolean }>(
                                `SELECT min(ticket) AS head, coalesce(bool_or(ticket=$2),false) AS mine
                            FROM ${t.locks} WHERE key=$1 AND expires > clock_timestamp()`,
                                [lock, ticket],
                            );
                            await settled(head, waiting);
                            const state = (await head).rows[0];
                            check();
                            if (!state?.mine)
                                throw new AgentkitError(
                                    "unavailable",
                                    `Lost the place in line for "${key}"`,
                                );
                            if (state.head === ticket) break;
                            await settled(
                                Promise.race([
                                    wake.promise,
                                    delay(LOCK_POLL, undefined, { ref: false }),
                                ]),
                                waiting,
                            );
                            check();
                            wake = Promise.withResolvers<void>();
                        }
                    } finally {
                        stop();
                    }
                } catch (error) {
                    await release();
                    throw error;
                }
                try {
                    if (expired()) expire();
                    held.signal.throwIfAborted();
                    check();
                    acquired();
                    return await ownership.run([...(ownership.getStore() ?? []), lease], () =>
                        fn(held.signal),
                    );
                } finally {
                    await release();
                }
            });
        },
        async beat(instance, at) {
            await query(
                `WITH stale AS (DELETE FROM ${t.alive} WHERE at < $2::bigint - 86400000)
                INSERT INTO ${t.alive}(id,at) VALUES ($1,$2::bigint)
                ON CONFLICT (id) DO UPDATE SET at=excluded.at`,
                [instance, at],
            );
        },
        async alive(since) {
            const { rows } = await query<{ id: string }>(
                `SELECT id FROM ${t.alive} WHERE at > $1::bigint`,
                [since],
            );
            return rows.map((row) => row.id);
        },
        async erase(scope) {
            const args = [scope.workspace, scope.user];
            await ready();
            await transaction(async (c) => {
                await c.query(
                    `DELETE FROM ${t.messages} WHERE workspace=$1 AND owner='' AND (
                        (role='user' AND author=$2) OR (role='assistant' AND run IN (
                            SELECT id::text FROM ${t.runs} WHERE workspace=$1 AND actor=$2)))`,
                    args,
                );
                await c.query(
                    `UPDATE ${t.threads} SET participants=array_remove(participants,$2)
                    WHERE workspace=$1 AND owner='' AND $2=ANY(participants)`,
                    args,
                );
                await c.query(
                    `UPDATE ${t.waits} SET data=jsonb_set(data #- '{answer,value}', '{answer,by}', '""')
                    WHERE workspace=$1 AND data #>> '{answer,by}'=$2`,
                    args,
                );
                await c.query(`DELETE FROM ${t.messages} WHERE workspace=$1 AND owner=$2`, args);
                await c.query(`DELETE FROM ${t.threads} WHERE workspace=$1 AND owner=$2`, args);
                await c.query(
                    `DELETE FROM ${t.memories}
                    WHERE workspace=$1 AND (bucket=$2 OR (bucket='' AND author=$2))`,
                    args,
                );
                await c.query(`DELETE FROM ${t.data} WHERE workspace=$1 AND actor=$2`, args);
                await c.query(`DELETE FROM ${t.notices} WHERE workspace=$1 AND actor=$2`, args);
            });
            // Runs and their events go in batches, so one person's history never makes one
            // huge transaction. Running erase again finishes the job if this is cut short.
            for (;;) {
                const gone = await pool.query(
                    `DELETE FROM ${t.runs} WHERE id IN (
                        SELECT id FROM ${t.runs} WHERE workspace=$1 AND actor=$2 LIMIT 200)`,
                    args,
                );
                if (!gone.rowCount) break;
            }
        },
    };
}
