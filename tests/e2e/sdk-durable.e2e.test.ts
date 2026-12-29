import { Client, Connection } from "@temporalio/client";
import { Worker } from "@temporalio/worker";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { z } from "zod";
import { it, expect, onTestFinished } from "vitest";
import {
    agent,
    AgentkitError,
    createRuntime,
    tool,
    workflow,
    type Policy,
    type Durable,
} from "@agentkit/sdk";
import { postgres } from "@agentkit/sdk/postgres";
import { anthropic } from "@agentkit/sdk/anthropic";
import { modelServer } from "../support/model-server.ts";
import { temporal, createWorker } from "@agentkit/sdk/temporal";
import { TEST_TEMPORAL_ADDRESS } from "../support/stack.ts";

it("dispatches through Temporal, expires a wait, and fires a scoped schedule", async () => {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const schema = "sdk_" + randomUUID().replaceAll("-", "");
    const store = postgres({ pool, schema });
    const options = { address: TEST_TEMPORAL_ADDRESS, taskQueue: schema };
    const driver = temporal(options),
        web = temporal(options);
    const scope = { workspace: "alpha", user: "sam" };
    const writes: string[] = [];
    const send = tool({
        name: "send",
        input: z.object({}),
        description: "Send",
        async run(_, ctx) {
            writes.push(ctx.callId);
            return "sent";
        },
    });
    const model = "claude-sonnet-5-5";
    const api = await modelServer("anthropic", model, [
        { prompt: "post", reply: { id: "first", name: "send", input: {} } },
        { result: { id: "first", content: "sent" }, reply: "sent" },
        { prompt: "post again", reply: { id: "late", name: "send", input: {} } },
        { result: { id: "late", error: true }, reply: "expired" },
    ]);
    onTestFinished(api.close);
    const a = agent({
        name: "mail",
        model: anthropic(model, { apiKey: api.apiKey, baseURL: api.baseURL, maxRetries: 0 }),
        instructions: "Send",
        tools: [send],
    });
    const flow = workflow({
        name: "report",
        input: z.string(),
        async run(ctx, q) {
            await ctx.sleep(q === "slow" ? "1h" : "120ms");
            return ctx.step("report", async () => (ctx.user ?? "workspace") + " " + q);
        },
    });
    const unsupported = workflow({
        name: "async_schema",
        input: z.string().refine(async () => true),
        async run(_, q) {
            return q;
        },
    });
    const config = {
        agents: [a],
        maxInput: 100,
        workflows: [flow, unsupported],
        store,
        policy: (): Policy => ({ waitsExpire: "3s" }),
    };
    const sdk = createRuntime({ ...config, durable: web, scope });
    await store.migrate();
    let loseReply = "";
    const attempts: string[] = [];
    const durable: Durable = {
        ...driver,
        bind(runtime, dispatch) {
            driver.bind(runtime, {
                ...dispatch,
                async fire(...args) {
                    const wake = await dispatch.fire(...args);
                    if (args[1] === loseReply) {
                        attempts.push(args[2]);
                        if (attempts.length === 1)
                            throw new Error("Lost schedule activity response");
                    }
                    return wake;
                },
            });
        },
    };
    const host = await createWorker(createRuntime({ ...config, durable }));
    try {
        await host.worker.runUntil(async () => {
            const run = sdk.run(a, "post", { thread: "inbox" });
            const wait = (await run.result).waits[0]!;
            expect((await sdk.approve(wait.id)).result?.text).toBe("sent");
            expect(writes).toHaveLength(1);
            const late = sdk.run(a, "post again");
            expect((await late.result).status).toBe("waiting");
            await expect
                .poll(async () => (await sdk.runs.get(late.id))?.result?.text, { timeout: 13000 })
                .toBe("expired");
            expect(writes).toHaveLength(1);
            await expect(
                sdk.schedules.add(a, { every: "1h", input: "x".repeat(101) }),
            ).rejects.toMatchObject({ code: "invalid_input" });
            await expect(
                sdk.schedules.add(flow, { every: "1h", input: "x".repeat(101) }),
            ).rejects.toMatchObject({ code: "invalid_input" });
            await expect(
                sdk.schedules.add(unsupported, { every: "1h", input: "summary" }),
            ).rejects.toMatchObject({ code: "invalid_config" });
            expect(await sdk.schedules.list()).toEqual([]);
            const schedule = await sdk.schedules.add(flow, { every: "1h", input: "summary" });
            try {
                await sdk.schedules.pause(schedule.id);
                expect((await sdk.schedules.list())[0]?.paused).toBe(true);
                await sdk.schedules.resume(schedule.id);
                await sdk.schedules.runNow(schedule.id);
                await expect
                    .poll(
                        async () =>
                            (await sdk.runs.list()).find((r) => r.agent === "report")?.result
                                ?.output,
                        { timeout: 10000 },
                    )
                    .toBe("sam summary");
            } finally {
                await sdk.schedules.delete(schedule.id);
            }
            expect(await sdk.schedules.list()).toEqual([]);
            const team = createRuntime({ ...config, durable: web }).workspace("alpha");
            const digest = await team.schedules.add(flow, { every: "1h", input: "digest" });
            try {
                expect(await sdk.schedules.list()).toEqual([]);
                await team.schedules.runNow(digest.id);
                const output = async () =>
                    (await team.runs.list()).find((r) => r.result?.output === "workspace digest");
                await expect.poll(output, { timeout: 10000 }).toBeTruthy();
                expect((await sdk.runs.list()).map((r) => r.id)).not.toContain(
                    (await output())?.id,
                );
            } finally {
                await team.schedules.delete(digest.id);
            }
            const weekday = await sdk.schedules.add(flow, {
                cron: "0 9 * * 1-5",
                timezone: "America/Vancouver",
                input: "weekday",
            });
            try {
                const connection = await Connection.connect({ address: TEST_TEMPORAL_ADDRESS });
                try {
                    const described = await new Client({ connection }).schedule
                        .getHandle("agentkit-schedule-" + weekday.id)
                        .describe();
                    expect(described.spec.timezone).toBe("America/Vancouver");
                } finally {
                    await connection.close();
                }
            } finally {
                await sdk.schedules.delete(weekday.id);
            }
            const at = new Date(Date.now() + 3600000);
            at.setUTCMinutes(59, 59, 990);
            const once = await sdk.schedules.add(flow, { at, input: "later" });
            try {
                const connection = await Connection.connect({ address: TEST_TEMPORAL_ADDRESS });
                try {
                    const scheduled = await new Client({ connection }).schedule
                        .getHandle("agentkit-schedule-" + once.id)
                        .describe();
                    expect(scheduled.info.nextActionTimes[0]?.getTime()).toBe(at.getTime() + 10);
                } finally {
                    await connection.close();
                }
            } finally {
                await sdk.schedules.delete(once.id);
            }
            await expect(
                sdk.schedules.add(flow, { at: new Date(0), input: "too late" }),
            ).rejects.toThrow();
            const reminder = await sdk.schedules.add(flow, { at, input: "one time" });
            loseReply = reminder.id;
            await sdk.schedules.runNow(reminder.id);
            await expect
                .poll(
                    async () =>
                        (await sdk.runs.list()).filter((r) => r.result?.output === "sam one time"),
                    { timeout: 12000 },
                )
                .toHaveLength(1);
            expect(attempts).toHaveLength(2);
            expect(attempts[1]).toBe(attempts[0]);
            expect(await sdk.schedules.list()).toEqual([]);
            const replay = sdk.run(flow, "replay");
            expect((await replay.result).output).toBe("sam replay");
            const connection = await Connection.connect({ address: TEST_TEMPORAL_ADDRESS });
            try {
                const api = new Client({ connection });
                const history = await api.workflow
                    .getHandle("agentkit-run-" + replay.id + "-1")
                    .fetchHistory();
                await Worker.runReplayHistory(
                    {
                        workflowsPath: fileURLToPath(
                            new URL(
                                "../../sdk/src/workflows/temporal-workflow.ts",
                                import.meta.url,
                            ),
                        ),
                    },
                    history,
                );
            } finally {
                await connection.close();
            }
            const slow = sdk.run(flow, "slow");
            await expect
                .poll(async () => (await store.get(scope, slow.id))?.timer?.at)
                .toBeTruthy();
            await slow.stop();
            expect((await slow.result).status).toBe("stopped");
            expect((await sdk.runs.list({ status: "stopped" })).map((r) => r.id)).toContain(
                slow.id,
            );
        });
    } finally {
        await host.close();
        await driver.close();
        await web.close();
        await pool.query("DROP SCHEMA \"" + schema + "\" CASCADE");
        await pool.end();
    }
});

it("recovers after two killed workers using the original key and stops uncertain writes", async () => {
    const { fork } = await import("node:child_process");
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const schema = "sdk_" + randomUUID().replaceAll("-", "");
    const store = postgres({ pool, schema });
    await store.migrate();
    const scope = { workspace: "office", user: "maya" };
    const durable = temporal({ address: TEST_TEMPORAL_ADDRESS, taskQueue: schema });
    const retried: string[] = [];
    await pool.query(
        `CREATE TABLE ${schema}.published(id text PRIMARY KEY, actor text, message text);
        CREATE TABLE ${schema}.attempts(agent text, id text, pid integer)`,
    );
    const model = "claude-sonnet-5-5";
    const endpoints = await Promise.all(
        ["safe", "uncertain"].map(async (name) => {
            const api = await modelServer("anthropic", model, [
                {
                    prompt: "post " + name,
                    tools: ["post"],
                    reply: { id: "post_" + name, name: "post", input: {} },
                },
                {
                    result: { id: "post_" + name, content: "already posted" },
                    forbid: ["provider-only"],
                    reply: "confirmed",
                },
            ]);
            onTestFinished(api.close);
            return { name, apiKey: api.apiKey, baseURL: api.baseURL };
        }),
    );
    const agents = endpoints.map(({ name, apiKey, baseURL }) =>
        agent({
            name,
            instructions: "Post",
            guardrails: "allow",
            model: anthropic(model, { apiKey, baseURL, maxRetries: 0 }),
            tools: [
                tool({
                    name: "post",
                    description: "Post",
                    input: z.object({}),
                    retry: name === "safe",
                    output: z.object({ status: z.string(), internal: z.string() }),
                    toModel: (receipt) => receipt.status,
                    async run(_, ctx) {
                        retried.push(ctx.callId);
                        const receipt = await pool.query(
                            `INSERT INTO ${schema}.published VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
                            [ctx.callId, ctx.user, name],
                        );
                        if (receipt.rowCount) throw new Error("Lost the original write");
                        return { status: "already posted", internal: "provider-only" };
                    },
                }),
            ],
        }),
    );
    const runtime = createRuntime({ store, durable, agents, scope });
    const launch = () =>
        fork(
            new URL("../support/sdk-worker.ts", import.meta.url),
            [schema, JSON.stringify(endpoints)],
            {
                execArgv: ["--conditions=agentkit-source"],
                silent: true,
            },
        );
    let worker = launch();
    let log = "";
    function capture(chunk: Buffer) {
        log += chunk.toString();
    }
    worker.stderr?.on("data", capture);
    try {
        const safe = runtime.run("safe", "post safe");
        const uncertain = runtime.run("uncertain", "post uncertain");
        await expect
            .poll(
                async () => {
                    if (worker.exitCode !== null) throw new Error(log);
                    return (
                        (await store.read(scope, "receipt:safe")) &&
                        (await store.read(scope, "receipt:uncertain"))
                    );
                },
                { timeout: 15000 },
            )
            .toBeTruthy();
        const published = async () =>
            (
                await pool.query<{ id: string; actor: string; message: string }>(
                    `SELECT * FROM ${schema}.published ORDER BY message`,
                )
            ).rows;
        const receipts = [
            { id: await store.read(scope, "receipt:safe"), actor: "maya", message: "safe" },
            {
                id: await store.read(scope, "receipt:uncertain"),
                actor: "maya",
                message: "uncertain",
            },
        ];
        expect(await published()).toEqual(receipts);
        const kill = async () => {
            const exited = new Promise<void>((resolve) => worker.once("exit", () => resolve()));
            expect(worker.kill("SIGKILL")).toBe(true);
            await exited;
        };
        const first = worker.pid;
        await kill();
        worker = launch();
        worker.stderr?.on("data", capture);
        const attempts = async () =>
            (
                await pool.query<{ agent: string; id: string; pid: number }>(
                    `SELECT * FROM ${schema}.attempts ORDER BY agent,pid`,
                )
            ).rows;
        await expect
            .poll(
                async () => {
                    if (worker.exitCode !== null) throw new Error(log);
                    return (await attempts()).some(
                        (a) => a.pid === worker.pid && a.agent === "safe",
                    );
                },
                { timeout: 55_000 },
            )
            .toBe(true);
        await kill();
        expect(await attempts()).toEqual(
            expect.arrayContaining([
                { agent: "safe", pid: first, id: receipts[0]!.id },
                { agent: "safe", pid: worker.pid, id: receipts[0]!.id },
                { agent: "uncertain", pid: first, id: receipts[1]!.id },
            ]),
        );
        expect(await attempts()).toHaveLength(3);
        expect(await published()).toEqual(receipts);
        const replacement = await createWorker(runtime);
        try {
            await replacement.worker.runUntil(async () => {
                expect((await safe.result).text).toBe("confirmed");
                expect((await uncertain.result).error).toContain("Unknown outcome");
                expect(retried).toEqual([await store.read(scope, "receipt:safe")]);
                const reconciled = await runtime.runs.reconcile(uncertain.id, {
                    output: { status: "already posted", internal: "provider-only" },
                });
                const events = await runtime.runs.events(uncertain.id);
                expect(events).toContainEqual(
                    expect.objectContaining({ type: "result", output: "already posted" }),
                );
                expect(JSON.stringify(events)).not.toContain("provider-only");
                expect(JSON.stringify(await store.get(scope, uncertain.id))).not.toContain(
                    "provider-only",
                );
                expect(reconciled).toMatchObject({ status: "done", text: "confirmed" });
                expect(retried).toHaveLength(1);
                expect(await published()).toEqual(receipts);
            });
        } finally {
            await replacement.close();
        }
    } finally {
        if (!worker.killed) worker.kill("SIGKILL");
        await durable.close();
        await pool.query("DROP SCHEMA \"" + schema + "\" CASCADE");
        await pool.end();
    }
}, 135_000);

it("ends a run as failed when its job can't run, instead of leaving it running", async () => {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const schema = "sdk_" + randomUUID().replaceAll("-", "");
    const store = postgres({ pool, schema });
    await store.migrate();
    const scope = { workspace: "office", user: "maya" };
    const options = { address: TEST_TEMPORAL_ADDRESS, taskQueue: schema };
    const web = temporal(options),
        driver = temporal(options);
    const flow = workflow({
        name: "report",
        input: z.string(),
        async run(_, q) {
            return q;
        },
    });
    // The worker was deployed without this workflow, so no retry can help.
    const host = await createWorker(createRuntime({ store, durable: driver }));
    try {
        await host.worker.runUntil(async () => {
            const sdk = createRuntime({ workflows: [flow], store, durable: web, scope });
            const run = sdk.run(flow, "x");
            await run.result;
            expect((await sdk.runs.get(run.id))?.result).toMatchObject({
                status: "failed",
                code: "unknown_target",
                error: "Unknown run target \"report\"",
            });
        });
    } finally {
        await host.close();
        await driver.close();
        await web.close();
        await pool.query("DROP SCHEMA \"" + schema + "\" CASCADE");
        await pool.end();
    }
});

it("routes 100 concurrent invoice jobs across two workers without mixing customers", async () => {
    const schema = "sdk_" + randomUUID().replaceAll("-", "");
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 16 });
    const store = postgres({ pool, schema });
    const options = { address: TEST_TEMPORAL_ADDRESS, taskQueue: schema };
    const open = (identity: string) => {
        const issue = workflow({
            name: "invoice",
            input: z.string(),
            async run(ctx, invoice) {
                return ctx.step(
                    "issue",
                    async () => {
                        const ref = [ctx.workspace, ctx.user, invoice].join("/");
                        await pool.query(`INSERT INTO ${schema}.invoices VALUES ($1,$2)`, [
                            ref,
                            identity,
                        ]);
                        return ref;
                    },
                    { retry: false },
                );
            },
        });
        const durable = temporal({
            ...options,
            worker: { identity, maxConcurrentActivityTaskExecutions: 4 },
        });
        const sdk = createRuntime({ store, durable, workflows: [issue] });
        return {
            sdk,
            issue,
            async close() {
                await sdk.close();
                await durable.close();
            },
        };
    };
    const client = open("gateway"),
        east = open("east"),
        west = open("west");
    try {
        await store.migrate();
        await pool.query(`CREATE TABLE ${schema}.invoices(ref text,worker text)`);
        const first = await createWorker(east.sdk);
        try {
            const second = await createWorker(west.sdk);
            try {
                await first.worker.runUntil(() =>
                    second.worker.runUntil(async () => {
                        const jobs = Array.from({ length: 100 }, (_, i) => ({
                            workspace: "office-" + Math.floor(i / 10),
                            user: "customer-" + (i % 10),
                            invoice: "inv-" + i,
                        }));
                        const expected = await Promise.all(
                            jobs.map(async ({ workspace, user, invoice }) => {
                                const sdk = client.sdk.for({ workspace, user });
                                const run = sdk.run(client.issue, invoice);
                                const ref = [workspace, user, invoice].join("/");
                                expect(await run.result).toMatchObject({
                                    status: "done",
                                    output: ref,
                                });
                                expect((await sdk.runs.get(run.id))?.result?.output).toBe(ref);
                                return ref;
                            }),
                        );
                        const { rows } = await pool.query<{ ref: string; worker: string }>(
                            `SELECT * FROM ${schema}.invoices`,
                        );
                        expect(rows.map((r) => r.ref).sort()).toEqual(expected.sort());
                        expect(new Set(rows.map((r) => r.worker))).toEqual(
                            new Set(["east", "west"]),
                        );
                    }),
                );
            } finally {
                await second.close();
            }
        } finally {
            await first.close();
        }
    } finally {
        await Promise.all([client.close(), east.close(), west.close()]);
        await store.close();
        await pool.end();
    }
}, 120_000);

it("ignores an earlier Temporal activity failing after approval starts a timer", async () => {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const schema = "sdk_" + randomUUID().replaceAll("-", "");
    const store = postgres({ pool, schema });
    await store.migrate();
    const driver = temporal({ address: TEST_TEMPORAL_ADDRESS, taskQueue: schema });
    const scope = { workspace: "office", user: "maya" };
    const waiting = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    let lateFailure = false;
    const durable: Durable = {
        ...driver,
        bind(runtime, dispatch) {
            driver.bind(runtime, {
                ...dispatch,
                async run(job, signal) {
                    const wake = await dispatch.run(job, signal);
                    if (job.version === 1) {
                        waiting.resolve();
                        await resumed.promise;
                        throw new AgentkitError("invalid_config", "Lost activity response");
                    }
                    if (wake) {
                        resumed.resolve();
                        await settled.promise;
                    }
                    return wake;
                },
                async fail(...args) {
                    await dispatch.fail(...args);
                    lateFailure = true;
                    settled.resolve();
                },
            });
        },
    };
    const flow = workflow({
        name: "report",
        input: z.string(),
        async run(ctx, input) {
            await ctx.approval("send", { show: input });
            await ctx.sleep("100ms");
            return ctx.step("send", async () => "sent");
        },
    });
    const sdk = createRuntime({ scope, store, durable, workflows: [flow] });
    const host = await createWorker(sdk);
    try {
        await host.worker.runUntil(async () => {
            const run = sdk.run(flow, "Weekly report");
            await waiting.promise;
            const [approval] = await sdk.waits.list();
            const answer = await sdk.approve(approval!.id);
            expect(lateFailure).toBe(true);
            expect((await run.result).status).toBe("waiting");
            expect(answer.result).toMatchObject({ status: "done", output: "sent" });
            expect((await sdk.runs.get(run.id))?.result).toEqual(answer.result);
        });
    } finally {
        resumed.resolve();
        settled.resolve();
        await host.close();
        await sdk.close();
        await driver.close();
        await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
        await pool.end();
    }
});
