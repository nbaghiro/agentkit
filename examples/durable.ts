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
            const sdk = runtime.for({ workspace: "north", user: "maya" });
            const run = sdk.run(digest, "Daily summary");
            const result = await run.result;
            assert.equal(result.status, "done");
            assert.equal(result.output, "Daily summary for north");
            assert.equal((await sdk.runs.get(run.id))?.result?.output, result.output);
            process.stdout.write(result.output + "\n");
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
