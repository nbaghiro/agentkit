import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { postgres } from "@agentkit/sdk/postgres";
import { agent, createRuntime } from "@agentkit/sdk";
import { scriptedModel } from "@agentkit/sdk/testing";

const pool = new Pool({
    connectionString:
        process.env.TEST_DATABASE_URL ?? "postgres://agentkit:agentkit@127.0.0.1:9404/agentkit",
});
const schema = "example_" + randomUUID().replaceAll("-", "");

const scope = { workspace: "north", user: "maya" };
const help = agent({
    name: "orders",
    instructions: "Answer order questions.",
    model: scriptedModel(["Order 42 is ready."]),
});
const firstStore = postgres({ pool, schema });
const nextStore = postgres({ pool, schema, migrate: false });
try {
    await firstStore.migrate();
    const first = createRuntime({ scope, agents: [help], store: firstStore });
    const run = first.run(help, "Is my order ready?", { thread: "order42" });
    assert.equal((await run.result).status, "done");
    await first.close();
    const second = createRuntime({ scope, agents: [help], store: nextStore });
    const saved = await second.runs.get(run.id);
    assert.equal(saved?.result?.text, "Order 42 is ready.");
    assert.equal((await second.threads.messages("order42")).length, 2);
    process.stdout.write(saved.result.text + "\n");
    await second.close();
} finally {
    await firstStore.close();
    await nextStore.close();
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
}
