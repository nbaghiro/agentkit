import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ContractTarget, Scenario } from "../../../sdk/src/testing.ts";
import type { ModelProvider } from "../../../sdk/src/core/engine.ts";
import type { Fetch } from "../../../sdk/src/providers/wire.ts";

// Serves an adapter's fixtures in place of the provider's API. Call one of a scenario gets
// `<scenario>.sse` (a stream) or `<scenario>.json` ({ status, body }); later calls get
// `text.sse`, the plain answer. "abort" streams nothing until the signal aborts.
export function fixtures(provider: string) {
    const dir = path.join(import.meta.dirname, "../../fixtures", provider);
    return (scenario: string) => {
        const bodies: string[] = [];
        const urls: string[] = [];
        const headers: Record<string, string>[] = [];
        const fetch: Fetch = async (url, init) => {
            bodies.push(typeof init.body === "string" ? init.body : "");
            urls.push(url);
            headers.push({ ...(init.headers as Record<string, string>) });
            const signal = init.signal ?? undefined;
            if (scenario === "abort")
                return new Response(
                    new ReadableStream({
                        start(controller) {
                            signal?.addEventListener("abort", () =>
                                controller.error(signal.reason),
                            );
                        },
                    }),
                    { status: 200 },
                );
            const first = bodies.length === 1;
            // A whole answer, cut halfway: at an event boundary and closed, or failing.
            if (first && (scenario === "dropped" || scenario === "unfinished")) {
                const whole = readFileSync(path.join(dir, "text.sse"), "utf8");
                const half = whole.slice(0, whole.lastIndexOf("\n\n", whole.length / 2) + 2);
                return new Response(
                    new ReadableStream({
                        start(controller) {
                            controller.enqueue(new TextEncoder().encode(half));
                            if (scenario === "dropped")
                                controller.error(new TypeError("terminated"));
                            else controller.close();
                        },
                    }),
                    { status: 200, headers: { "content-type": "text/event-stream" } },
                );
            }
            const name = first ? (scenario === "sibling" ? "replay" : scenario) : "text";
            const json = path.join(dir, name + ".json");
            if (existsSync(json)) {
                const { status, body } = JSON.parse(readFileSync(json, "utf8")) as {
                    status: number;
                    body: unknown;
                };
                return new Response(JSON.stringify(body), { status });
            }
            return new Response(readFileSync(path.join(dir, name + ".sse"), "utf8"), {
                status: 200,
                headers: { "content-type": "text/event-stream" },
            });
        };
        return { fetch, bodies, urls, headers };
    };
}

export function target(
    serve: ReturnType<typeof fixtures>,
    make: (fetch: Fetch) => ModelProvider,
): (scenario: Scenario) => ContractTarget {
    return (scenario) => {
        const served = serve(scenario);
        return { provider: make(served.fetch), sent: () => served.bodies };
    };
}
