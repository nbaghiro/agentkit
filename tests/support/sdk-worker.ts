import { Pool } from "pg";
import { z } from "zod";
import { agent, createRuntime, tool } from "@agentkit/sdk";
import { postgres } from "@agentkit/sdk/postgres";
import { anthropic } from "@agentkit/sdk/anthropic";
import { temporal, createWorker } from "@agentkit/sdk/temporal";
import { TEST_TEMPORAL_ADDRESS } from "./stack.ts";

const schema = process.argv[2]!;
const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
const store = postgres({ pool, schema });
const durable = temporal({ address: TEST_TEMPORAL_ADDRESS, taskQueue: schema });
if (!/^sdk_[a-f0-9]{32}$/.test(schema)) throw new Error("Unexpected worker schema");
const endpoints = z
    .array(
        z.object({
            name: z.string(),
            apiKey: z.string(),
            baseURL: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/),
        }),
    )
    .parse(JSON.parse(process.argv[3]!));
const agents = endpoints.map(({ name, apiKey, baseURL }) =>
    agent({
        name,
        instructions: "Post",
        guardrails: "allow",
        model: anthropic("claude-sonnet-5-5", { apiKey, baseURL, maxRetries: 0 }),
        tools: [
            tool({
                name: "post",
                description: "Post",
                input: z.object({}),
                retry: name === "safe",
                async run(_, ctx) {
                    const owner = { workspace: ctx.workspace, user: ctx.user ?? "" };
                    await pool.query(
                        `INSERT INTO ${schema}.published VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
                        [ctx.callId, ctx.user, name],
                    );
                    await pool.query(`INSERT INTO ${schema}.attempts VALUES ($1,$2,$3)`, [
                        name,
                        ctx.callId,
                        process.pid,
                    ]);
                    await store.update(owner, "receipt:" + name, () => ctx.callId);
                    return new Promise<never>(() => {});
                },
            }),
        ],
    }),
);
const host = await createWorker(createRuntime({ agents, store, durable }));
await host.worker.run();
