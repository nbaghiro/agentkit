/**
 * A consumer of the packed SDK. scripts/check-sdk.sh installs the tarball in an empty project,
 * copies this file there and runs it, so every import resolves through the published exports.
 */
import { modelServer } from "../support/model-server.ts";
import { agent, createRuntime, person } from "@agentkit/sdk";
import { handler } from "@agentkit/sdk/channels";
import { scriptedModel, toolCall } from "@agentkit/sdk/testing";

function check(condition: boolean, what: string): void {
    if (!condition) {
        throw new Error(`SDK consumer check failed: ${what}`);
    }
}

const helper = agent({
    name: "helper",
    instructions: "Be brief.",
    handoffs: [person("support")],
    model: scriptedModel([
        "first",
        "second",
        [toolCall("handoff", { to: "support", note: "Needs a person" })],
        "back",
    ]),
});
const scope = { workspace: "example", user: "maya" };
const shared = createRuntime({ agents: [helper] });
const fixed = createRuntime({ agents: [helper], scope });
const client = shared.for(scope);
check((await client.run(helper, "Hi").result).text === "first", "request binding");
check((await fixed.run(helper, "Hi").result).text === "second", "startup binding");

await client.memory.add({ text: "Use metric units" });
check((await client.memory.list()).length === 1, "memory");

const chat = handler(shared, "web", { agent: helper.name, identify: async () => scope });
const [run] = await client.runs.list();
check(run !== undefined, "run list");
const replay = await chat(new Request(`http://localhost/events?run=${run?.id ?? ""}`));
check((await replay.text()).includes("first"), "replay");

await client.run(helper, "Please transfer", { thread: "case" }).result;
check((await client.threads.get("case"))?.handedOff === "support", "human handoff");
check(await client.threads.resume("case"), "resume human handoff");
check(
    (await client.run(helper, "Hello again", { thread: "case" }).result).text === "back",
    "assistant resumed",
);

// A model named by id loads its adapter from the package on first use.
const api = await modelServer(
    "chat",
    "llama3.3",
    [{ prompt: "Hi", system: "Be brief.", reply: "local" }],
    true,
);
const originalHost = process.env.OLLAMA_HOST;
process.env.OLLAMA_HOST = api.origin;
try {
    const local = agent({ name: "local", instructions: "Be brief.", model: "ollama:llama3.3" });
    const runtime = createRuntime({ agents: [local], scope });
    const result = await runtime.run(local, "Hi").result;
    check(result.text === "local" && result.cost === 0, "model id");
    await runtime.close();
} finally {
    if (originalHost === undefined) delete process.env.OLLAMA_HOST;
    else process.env.OLLAMA_HOST = originalHost;
    await api.close();
}
await shared.close();
await fixed.close();
const { catalog } = await import("@agentkit/sdk");
check(catalog.get("openai:gpt-6.1-terra")?.provider === "openai", "catalog");
