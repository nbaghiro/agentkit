import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { z } from "zod";
import { agent, askUser, createRuntime, tool } from "@agentkit/sdk";
import { postgres } from "@agentkit/sdk/postgres";
import { scriptedModel, toolCall, type Script } from "@agentkit/sdk/testing";

const duration =
    z.coerce
        .number()
        .int()
        .min(0)
        .max(60)
        .parse(process.env.AGENTKIT_SOAK_MINUTES ?? 0) * 60_000;
const count = 200;

async function queries(pool: Pool, schema: string) {
    const { rows } = await pool.query<{ total: string }>(
        "SELECT coalesce(sum(calls),0)::text AS total FROM pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND strpos(query,$1)>0",
        [schema],
    );
    return Number(rows[0]!.total);
}

async function batch(pool: Pool, schema: string, round: number) {
    const send = tool({
        name: "send",
        description: "Send a reviewed dispatch note",
        effect: "send",
        input: z.object({ note: z.string() }),
        async run({ note }, ctx) {
            await pool.query(`INSERT INTO ${schema}.dispatches VALUES ($1,$2,$3,$4)`, [
                ctx.callId,
                ctx.workspace,
                ctx.user,
                note,
            ]);
            return "sent";
        },
    });
    const respond: Script = (request) => {
        const block = request.messages.at(-1)?.content.at(-1);
        if (block?.type === "tool_result") return "Delivered";
        if (block?.type !== "text") throw new Error("Expected the customer's note");
        return [toolCall("send", { note: block.text }, "send")];
    };
    const assistant = agent({
        name: "dispatch",
        instructions: "Send only the requested note",
        tools: [send],
        model: scriptedModel(Array.from({ length: 2 * count }, () => respond)),
    });
    const replicas = Array.from({ length: 4 }, () => {
        const store = postgres({ pool, schema });
        const runtime = createRuntime({ store, agents: [assistant] });
        return { runtime, store };
    });
    const client = (i: number) => replicas[i % replicas.length]!.runtime;
    const owners = Array.from({ length: count }, (_, i) => ({
        workspace: "team-" + Math.floor(i / 10),
        user: "user-" + (i % 10),
        note: "dispatch-" + round + "-" + i,
    }));
    const timed = async <T>(task: () => Promise<T>) => {
        const start = performance.now();
        const value = await task();
        return { value, ms: performance.now() - start };
    };
    try {
        await Promise.all(replicas.map(({ store }) => store.migrate()));
        const before = await queries(pool, schema);
        const start = performance.now();
        const pending = await Promise.all(
            owners.map(({ workspace, user, note }, i) =>
                timed(async () => {
                    const run = client(i).for({ workspace, user }).run(assistant, note);
                    const result = await run.result;
                    expect(
                        result.status,
                        JSON.stringify({ round, i, code: result.code, error: result.error }),
                    ).toBe("waiting");
                    const wait = result.waits[0]!;
                    expect(wait).toMatchObject({
                        input: { note },
                        kind: "approval",
                        askedBy: user,
                        workspace,
                    });
                    return wait;
                }),
            ),
        );
        expect((await pool.query(`SELECT * FROM ${schema}.dispatches`)).rowCount).toBe(0);
        const decisions = await Promise.all(
            owners.map(({ workspace, user }, i) =>
                timed(async () => {
                    const wait = pending[i]!.value;
                    const responses = await Promise.all(
                        [1, 2].map((n) =>
                            client(i + n)
                                .for({ workspace, user })
                                .approve(wait.id),
                        ),
                    );
                    expect(responses.map((a) => a.status).sort()).toEqual(["already", "approved"]);
                    expect(responses.find((a) => a.status === "approved")?.result?.status).toBe(
                        "done",
                    );
                }),
            ),
        );
        const elapsed = performance.now() - start;
        const queriesPerRun = ((await queries(pool, schema)) - before) / count;
        const saved = await pool.query<{ id: string }>(
            `SELECT * FROM ${schema}.dispatches ORDER BY id`,
        );
        expect(saved.rows).toEqual(
            owners
                .map((owner, i) => ({ ...owner, id: pending[i]!.value.callId }))
                .sort((a, b) => (a.id < b.id ? -1 : 1)),
        );
        const p95 = (values: { ms: number }[]) =>
            Math.ceil(values.map((v) => v.ms).sort((a, b) => a - b)[Math.ceil(count * 0.95) - 1]!);
        return {
            round,
            startP95: p95(pending),
            approveP95: p95(decisions),
            runsPerSecond: (count * 1000) / elapsed,
            queriesPerRun,
        };
    } finally {
        await Promise.all(
            replicas.map(async ({ runtime, store }) => {
                await runtime.close();
                await store.close();
            }),
        );
    }
}

it(
    "races 400 approvals across four runtimes for 200 distinct customer requests",
    async () => {
        const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 16 });
        const started = performance.now();
        let round = 0;
        let baseline = 0;
        try {
            await pool.query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
            do {
                const schema = "sdk_" + randomUUID().replaceAll("-", "");
                await pool.query(
                    `CREATE SCHEMA ${schema}; CREATE TABLE ${schema}.dispatches(id text,workspace text,"user" text,note text)`,
                );
                const report = await batch(pool, schema, round);
                await pool.query(`DROP SCHEMA ${schema} CASCADE`);
                expect(pool.waitingCount).toBe(0);
                expect(pool.idleCount).toBe(pool.totalCount);
                const rss = Math.round(process.memoryUsage.rss() / 1024 / 1024);
                if (round === 0) baseline = rss;
                process.stdout.write(JSON.stringify({ ...report, rssMiB: rss }) + "\n");
                expect(report.queriesPerRun).toBeGreaterThan(1);
                expect(report.queriesPerRun).toBeLessThan(100);
                expect(report.startP95).toBeLessThan(12000);
                expect(report.approveP95).toBeLessThan(12000);
                expect(report.runsPerSecond).toBeGreaterThan(10);
                expect(rss - baseline).toBeLessThan(256);
                round++;
            } while (performance.now() - started < duration);
        } finally {
            await pool.end();
        }
    },
    duration + 100_000,
);

const seed = z.coerce
    .number()
    .int()
    .min(1)
    .max(0xffffffff)
    .parse(process.env.AGENTKIT_TEST_SEED ?? 73194);

it(`isolates shuffled users, approvals and remembered grants in shared storage (seed ${seed})`, async () => {
    let state = seed;
    function next(max: number) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor((state / 2 ** 32) * max);
    }
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const schema = "sdk_" + randomUUID().replaceAll("-", "");
    const store = postgres({ pool, schema });
    const publish = tool({
        name: "publish",
        description: "Publish weekly report",
        effect: "send",
        input: z.object({ report: z.string() }),
        async run({ report }, ctx) {
            await pool.query(`INSERT INTO ${schema}.reports VALUES ($1,$2,$3)`, [
                ctx.workspace,
                ctx.user,
                report,
            ]);
            return "published";
        },
    });
    const respond: Script = (request) =>
        request.messages.at(-1)?.content.some((c) => c.type === "tool_result")
            ? "Reviewed"
            : [toolCall("publish", { report: "weekly" }, "post")];
    const model = scriptedModel(Array.from({ length: 36 * 6 }, () => respond));
    const assistant = agent({
        name: "reports",
        instructions: "Publish weekly reports",
        model,
        memory: { memories: "user" },
        tools: [publish],
    });
    const runtime = createRuntime({ store, agents: [assistant] });
    const users = Array.from({ length: 36 }, (_, i) => {
        const scope = { workspace: "org-" + Math.floor(i / 6), user: "member-" + (i % 6) };
        return { scope, sdk: runtime.for(scope), note: "private-" + (1000 + i) };
    });
    for (let i = users.length - 1; i > 0; i--) {
        const j = next(i + 1);
        [users[i], users[j]] = [users[j]!, users[i]!];
    }
    try {
        await store.migrate();
        await pool.query(`CREATE TABLE ${schema}.reports(org text,actor text,report text)`);
        const pending = await Promise.all(
            users.map(async ({ scope, sdk, note }) => {
                await sdk.memory.add({ text: note, importance: 1 });
                const run = sdk.run(assistant, "Publish weekly for " + note, { thread: "weekly" });
                const [wait] = (await run.result).waits;
                expect(wait).toMatchObject({ workspace: scope.workspace, askedBy: scope.user });
                return { id: run.id, wait: wait!.id };
            }),
        );
        for (const request of model.requests) {
            const marker = JSON.stringify(request.messages).match(/private-\d+/)?.[0];
            expect(marker).toBeDefined();
            expect(JSON.stringify(request.system).match(/private-\d+/g)).toEqual([marker]);
        }
        await Promise.all(
            users.map(async ({ scope, sdk, note }, i) => {
                const probes = (["workspace", "user"] as const).map((key) => {
                    const others = users.flatMap((u, j) =>
                        j !== i && u.scope[key] === scope[key] ? [j] : [],
                    );
                    return pending[others[next(others.length)]!]!;
                });
                expect((await sdk.threads.messages("weekly")).map((m) => m.text)).toEqual([
                    "Publish weekly for " + note,
                ]);
                for (const foreign of probes) {
                    expect(await sdk.runs.get(foreign.id)).toBeUndefined();
                    expect(await sdk.runs.events(foreign.id)).toEqual([]);
                    expect(await sdk.waits.get(foreign.wait)).toBeUndefined();
                    await expect(
                        sdk.approve(foreign.wait, { remember: true }),
                    ).rejects.toMatchObject({ code: "wait_unavailable" });
                }
            }),
        );
        expect((await pool.query(`SELECT * FROM ${schema}.reports`)).rowCount).toBe(0);
        const expected: string[] = [];
        for (const [i, { scope, sdk }] of users.entries()) {
            const wait = pending[i]!.wait;
            const actor = scope.workspace + "/" + scope.user;
            if (i % 4 === 0) {
                await sdk.decline(wait);
            } else {
                expect((await sdk.approve(wait, { remember: true })).status).toBe("approved");
                expected.push(actor);
                const grants = await sdk.grants.list();
                expect(grants).toHaveLength(1);
                if (i % 4 === 1) await sdk.grants.delete(grants[0]!.id);
                if (i % 4 === 2) await sdk.erase();
            }
        }
        await Promise.all(
            users.map(async ({ sdk, note, scope }, i) => {
                const granted = i % 4 === 3;
                expect(await sdk.grants.list()).toHaveLength(granted ? 1 : 0);
                expect((await sdk.memory.list()).map((n) => n.text)).toEqual(
                    i % 4 === 2 ? [] : [note],
                );
                expect(!!(await sdk.runs.get(pending[i]!.id))).toBe(i % 4 !== 2);
                const result = await sdk.run(assistant, "Publish weekly again", {
                    thread: "weekly",
                }).result;
                expect(result.status).toBe(granted ? "done" : "waiting");
                if (granted) expected.push(scope.workspace + "/" + scope.user);
                else await sdk.decline(result.waits[0]!.id);
            }),
        );
        const rows = await pool.query<{ actor: string }>(
            `SELECT org||'/'||actor AS actor FROM ${schema}.reports WHERE report='weekly'`,
        );
        expect(rows.rows.map((r) => r.actor).sort()).toEqual(expected.sort());
    } finally {
        await runtime.close();
        await store.close();
        await pool.end();
    }
}, 60_000);

it("keeps a customer's answered questions visible after 500 newer answers by a teammate", async () => {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 16 });
    const schema = "sdk_" + randomUUID().replaceAll("-", "");
    const store = postgres({ pool, schema });
    const respond: Script = (request) =>
        request.messages.at(-1)?.content.some((c) => c.type === "tool_result")
            ? "Saved"
            : [toolCall("ask_user", { question: "Which calendar?" }, "calendar")];
    const planner = agent({
        name: "planner",
        instructions: "Confirm the preferred calendar",
        tools: [askUser],
        model: scriptedModel(Array.from({ length: 502 * 2 }, () => respond)),
    });
    const runtime = createRuntime({ store, agents: [planner] });
    const member = (user: string) => runtime.for({ workspace: "team", user });
    const ask = async (user: string) => {
        const sdk = member(user);
        const result = await sdk.run(planner, "Schedule a meeting").result;
        const wait = result.waits[0]!;
        expect(wait.kind).toBe("question");
        expect((await sdk.answer(wait.id, "work")).result?.text).toBe("Saved");
        return wait.id;
    };
    try {
        await store.migrate();
        const first = await ask("alice");
        const second = await ask("alice");
        for (let i = 0; i < 20; i++)
            await Promise.all(Array.from({ length: 25 }, () => ask("bob")));
        const status = "answered" as const;
        const alice = member("alice");
        const bob = await member("bob").waits.list({ status });
        expect(bob).toHaveLength(500);
        expect((await alice.waits.list({ status })).map((w) => w.id)).toEqual([second, first]);
        expect(
            (await alice.waits.list({ status, before: second, limit: 1 })).map((w) => w.id),
        ).toEqual([first]);
        expect(await alice.waits.list({ status, before: bob[0]!.id })).toEqual([]);
    } finally {
        await runtime.close();
        await store.close();
        await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        await pool.end();
    }
}, 120_000);
