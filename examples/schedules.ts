import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { postgres } from "@agentkit/sdk/postgres";
import { createRuntime, workflow } from "@agentkit/sdk";
import { createWorker, temporal } from "@agentkit/sdk/temporal";
import { z } from "zod";

const pool = new Pool({
    connectionString:
        process.env.TEST_DATABASE_URL ?? "postgres://agentkit:agentkit@127.0.0.1:9404/agentkit",
});
const schema = "example_" + randomUUID().replaceAll("-", "");

const store = postgres({ pool, schema });
const durable = temporal({ address: "127.0.0.1:9406", taskQueue: schema });
const digest = workflow({
    name: "digest",
    input: z.string(),
    async run(ctx, subject) {
        await ctx.sleep("100ms");
        return ctx.step("summarize", async () => subject + " for " + ctx.workspace);
    },
});
const runtime = createRuntime({ store, durable, workflows: [digest] });
try {
    await store.migrate();
    const host = await createWorker(runtime);
    try {
        await host.worker.runUntil(async () => {
            const team = runtime.workspace("north");
            const schedule = await team.schedules.add(digest, {
                every: "1h",
                input: "Hourly summary",
            });
            try {
                await team.schedules.runNow(schedule.id);
                const deadline = Date.now() + 20_000;
                while (Date.now() < deadline) {
                    const finished = (await team.runs.list()).find(
                        (run) => run.result?.status === "done",
                    );
                    if (finished) {
                        assert.equal(finished.result?.output, "Hourly summary for north");
                        process.stdout.write("Hourly summary for north\n");
                        return;
                    }
                    await delay(100);
                }
                throw new Error("The scheduled run did not finish");
            } finally {
                await team.schedules.delete(schedule.id);
            }
        });
    } finally {
        await host.close();
    }
} finally {
    await runtime.close();
    await durable.close();
    await store.close();
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
}
