import pg from "pg";
import type { TestProject } from "vitest/node";
import { TEST_DATABASE_URL } from "./stack.ts";

export default async function setup(project: TestProject) {
    const url = new URL(String(project.config.env.TEST_DATABASE_URL));
    const name = url.pathname.slice(1);
    if (!/^sdk_[a-f0-9]{32}$/.test(name) || url.href !== new URL(name, TEST_DATABASE_URL).href) {
        throw new Error("Expected an isolated SDK test database");
    }

    async function query(sql: string) {
        const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
        await client.connect();
        try {
            await client.query(sql);
        } finally {
            await client.end();
        }
    }

    await query(`CREATE DATABASE "${name}"`);
    return () => query(`DROP DATABASE "${name}" WITH (FORCE)`);
}
