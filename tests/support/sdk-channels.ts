import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

export type Route = (request: Request) => Promise<Response>;

async function toRequest(
    base: string,
    req: IncomingMessage,
    signal: AbortSignal,
): Promise<Request> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers))
        if (typeof value === "string") headers.set(key, value);
        else if (Array.isArray(value)) for (const v of value) headers.append(key, v);
    const method = req.method ?? "GET";
    return new Request(base + (req.url ?? "/"), {
        method,
        signal,
        headers,
        ...(method === "GET" || method === "HEAD" ? {} : { body: Buffer.concat(chunks) }),
    });
}
async function write(res: ServerResponse, response: Response) {
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) {
        res.end();
        return;
    }
    for await (const chunk of response.body) res.write(chunk);
    res.end();
}

export async function serveApp() {
    const routes = new Map<string, Route>();
    const server = createServer((req, res) => {
        const prefix = [...routes.keys()].find((p) => (req.url ?? "").startsWith(p));
        const route = prefix === undefined ? undefined : routes.get(prefix);
        if (!route || prefix === undefined) {
            res.writeHead(404).end();
            return;
        }
        req.url = (req.url ?? "").slice(prefix.length) || "/";
        const disconnected = new AbortController();
        res.once("close", () => disconnected.abort());
        toRequest(url, req, disconnected.signal)
            .then(route)
            .then((response) => write(res, response))
            .catch(() => res.writeHead(500).end());
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    return {
        url,
        mount(prefix: string, route: Route) {
            routes.set(prefix, route);
        },
        close: () =>
            new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
            }),
    };
}
