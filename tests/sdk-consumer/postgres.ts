import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { Pool } from "pg";
import { agent, createRuntime, tool } from "@agentkit/sdk";
import { ollama } from "@agentkit/sdk/ollama";
import { postgres } from "@agentkit/sdk/postgres";
import { modelServer } from "../support/model-server.ts";
import { TEST_DATABASE_URL } from "../support/stack.ts";

const reader = process.argv[3];
const database = reader ? process.argv[2]! : "consumer_" + randomUUID().replaceAll("-", "");
assert.match(database, /^consumer_[a-f0-9]{32}$/);
const admin = new Pool({ connectionString: new URL("/postgres", TEST_DATABASE_URL).href });
const pool = new Pool({ connectionString: new URL("/" + database, TEST_DATABASE_URL).href });
const scope = { workspace: "shop", user: "maya" };
const store = postgres({ pool, migrate: false });
const model = "llama3.3";
const api = await modelServer(
    "chat",
    model,
    reader
        ? []
        : [
              {
                  prompt: "File a return",
                  reply: { id: "return42", name: "file_return", input: {} },
              },
              { result: { id: "return42", content: { order: 42 } }, reply: "Return filed." },
          ],
    true,
);
const returns = agent({
    name: "returns",
    model: ollama(model, { baseURL: api.baseURL }),
    instructions: "File returns.",
    tools: [
        tool({
            name: "file_return",
            description: "Return the current order",
            effect: "write",
            input: {
                "~standard": {
                    jsonSchema: { input: () => ({ type: "object", properties: {} }) },
                    validate: () => ({ value: {} }),
                },
            },
            async run(_, ctx) {
                await pool.query(`INSERT INTO public.returns VALUES ($1,$2,42)`, [
                    ctx.callId,
                    ctx.user,
                ]);
                return { order: 42 };
            },
        }),
    ],
});

let created = false;
try {
    if (!reader) {
        await admin.query(`CREATE DATABASE "${database}"`);
        created = true;
        await pool.query(
            "CREATE TABLE public.returns(id text PRIMARY KEY, actor text, order_id int)",
        );
        await postgres({ pool }).migrate();
        const tables = await pool.query(
            "SELECT tablename FROM pg_tables WHERE schemaname='public'",
        );
        assert.deepEqual(tables.rows, [{ tablename: "returns" }]);
    }
    const runtime = createRuntime({ scope, store, agents: [returns] });
    try {
        if (reader) {
            const saved = await runtime.runs.get(reader);
            assert.equal(saved?.result?.text, "Return filed.");
            const { rows } = await pool.query(`SELECT actor, order_id FROM public.returns`);
            assert.deepEqual(rows, [{ actor: "maya", order_id: 42 }]);
        } else {
            const run = runtime.run(returns, "File a return");
            const wait = (await run.result).waits[0];
            assert(wait);
            assert.equal((await runtime.approve(wait.id)).result?.status, "done");
            await runtime.close();
            await promisify(execFile)(process.execPath, [import.meta.filename, database, run.id], {
                timeout: 15000,
            });
            process.stdout.write("Packed SDK persisted one approved return across processes\n");
        }
    } finally {
        await runtime.close();
    }
} finally {
    try {
        await pool.end();
        if (created) await admin.query(`DROP DATABASE "${database}"`);
    } finally {
        await admin.end();
        await api.close();
    }
}
