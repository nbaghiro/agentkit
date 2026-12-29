import type { Pool } from "pg";
import { z } from "zod";
import { serveApp } from "./sdk-channels.ts";

export async function businessServer(pool: Pool, schema: string) {
    await pool.query(`CREATE TABLE ${schema}.refunds (
        workspace text, operation text, actor text, amount integer, PRIMARY KEY(workspace,operation));
        CREATE TABLE ${schema}.calendar (
        workspace text, slot text, actor text, PRIMARY KEY(workspace,slot));
        CREATE TABLE ${schema}.mail (
        workspace text, operation text, recipient text, slot text, PRIMARY KEY(workspace,operation));
        CREATE TABLE ${schema}.contacts (workspace text, customer text, email text, note text, PRIMARY KEY(workspace,customer));
        INSERT INTO ${schema}.contacts VALUES ('north','42','maya@example.test','staff-only billing note'),
            ('south','42','other@example.test','confidential')`);
    const app = await serveApp();
    const attempts: string[] = [];
    let loseResponse = false;
    app.mount("/api", async (request) => {
        const workspace = request.headers.get("x-workspace");
        const actor = request.headers.get("x-actor");
        if (!workspace || !actor) return new Response(null, { status: 401 });
        const path = new URL(request.url).pathname;
        if (request.method === "GET" && path.startsWith("/contacts/")) {
            const { rows } = await pool.query(
                `SELECT email,note FROM ${schema}.contacts WHERE workspace=$1 AND customer=$2`,
                [workspace, path.slice("/contacts/".length)],
            );
            return rows.length ? Response.json(rows[0]) : new Response(null, { status: 404 });
        }
        const key = request.headers.get("idempotency-key");
        if (request.method !== "POST" || !key) return new Response(null, { status: 400 });
        const body: unknown = await request.json();
        if (path === "/refunds") {
            const { amount } = z.object({ amount: z.number().int().positive() }).parse(body);
            attempts.push(key);
            const { rows } = await pool.query<{ amount: number }>(
                `INSERT INTO ${schema}.refunds VALUES ($1,$2,$3,$4)
            ON CONFLICT(workspace,operation) DO UPDATE SET operation=excluded.operation
            WHERE refunds.actor=excluded.actor AND refunds.amount=excluded.amount RETURNING amount`,
                [workspace, key, actor, amount],
            );
            if (!rows.length) return new Response(null, { status: 409 });
            if (loseResponse) {
                loseResponse = false;
                return new Response(null, { status: 503 });
            }
            return Response.json({ ...rows[0], token: "private processor" });
        }
        if (path === "/calendar") {
            const { slot } = z.object({ slot: z.string() }).parse(body);
            const result = await pool.query(
                `INSERT INTO ${schema}.calendar VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
                [workspace, slot, actor],
            );
            return Response.json(
                { booked: !!result.rowCount },
                { status: result.rowCount ? 201 : 409 },
            );
        }
        if (path === "/mail") {
            const { recipient, slot } = z
                .object({ recipient: z.email(), slot: z.string() })
                .parse(body);
            await pool.query(
                `INSERT INTO ${schema}.mail VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
                [workspace, key, recipient, slot],
            );
            return Response.json({ sent: true });
        }
        return new Response(null, { status: 404 });
    });
    return {
        close: app.close,
        attempts,
        loseNextRefundResponse() {
            loseResponse = true;
        },
        async request(
            path: string,
            ctx: {
                workspace: string;
                user?: string | undefined;
                callId: string;
                signal: AbortSignal;
            },
            body?: object,
        ) {
            if (!ctx.user) throw new Error("A customer identity is required");
            const res = await fetch(app.url + "/api/" + path, {
                method: body ? "POST" : "GET",
                headers: {
                    "x-workspace": ctx.workspace,
                    "x-actor": ctx.user,
                    "idempotency-key": ctx.callId,
                    "content-type": "application/json",
                },
                ...(body ? { body: JSON.stringify(body) } : {}),
                signal: ctx.signal,
            });
            if (!res.ok && !(path === "calendar" && res.status === 409))
                throw new Error("Service returned " + res.status);
            return res.json();
        },
    };
}
