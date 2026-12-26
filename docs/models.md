# The model layer

agentkit talks to models through one small streaming contract. Six providers are built on it: Anthropic, OpenAI, Google Gemini, xAI, OpenRouter and Ollama, plus any server that speaks OpenAI's Chat Completions. A bundled catalog holds each model's capabilities and prices, so the runtime can check agents at startup and a product can build a model picker from it.

## Naming a model

```ts
import { agent, createRuntime } from "@agentkit/sdk";
import { anthropic } from "@agentkit/sdk/anthropic";

const runtime = createRuntime({
    models: {
        smart: "anthropic:claude-opus-5-6",
        fast: anthropic("claude-haiku-5-5", { effort: "low" }),
    },
});

const support = agent({
    name: "support",
    instructions: "Answer billing questions.",
    model: ["smart", "openai:gpt-6.2-sol"], // a role, then a model; falls back in order
});
```

An agent's `model`, a value in `models` and each entry of a fallback list can be one of three things:

- **A model id**, `"provider:model"`, such as `"openai:gpt-6.1-terra"`. This is the form to store in data: an agent row that `loadAgent` reads, a role in config, or the choice a settings screen saves. It's the same string the provider reports as its `id`, so the id you write is the one you read in `start` and `step` events. Only the first `:` separates the provider, so `"openrouter:anthropic/claude-sonnet-5-6"` and `"ollama:llama3.3:70b"` both work.
- **A role name**, a key of `createRuntime({ models })`. Role names follow the rule for agent and tool names, `^[a-zA-Z0-9_-]{1,64}$`, so they never contain `:`. A role's value is a provider or a model id, not another role.
- **A provider instance** from a factory, for options a string can't carry: a key of its own, a base URL, a client, `rates`, `thinking` or `body`.

A model id must be in the catalog, except for `openrouter` and `ollama`, which take any model. For a model the catalog doesn't list, pass a factory with `rates`. Unknown providers, ids missing from the catalog and retired models fail at startup with `invalid_config`.

## Keys

Built-in providers read their key from the environment: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` (then `GOOGLE_API_KEY`), `XAI_API_KEY` and `OPENROUTER_API_KEY`. Ollama takes no key and reads `OLLAMA_HOST`. Keys are never logged or put in error messages.

A product with keys per workspace passes `modelKeys`:

```ts
createRuntime({
    models: { smart: "openai:gpt-6.1-terra" },
    modelKeys: async (provider, scope) => vault.modelKey(scope.workspace, provider),
});
```

It's called with the provider (`"openai"`) and the run's scope before a call to a model named by id. A string is the key. `undefined` means "use the environment's key". `null` means this scope has no key: the call fails with "No key for openai" instead of billing the environment's key, which is what a bring-your-own-key product wants for a workspace that hasn't added one. The runtime keeps one provider per model and key.

Without `modelKeys`, a model id whose key is missing from the environment fails at startup. With it, the scope isn't known until a run starts, so a missing key fails the call with `model_error` ("No key for openai") and the next model in the list takes over.

`modelKeys` is separate from `credentials`. `credentials("google", …)` already means a tool's Google account, and a null there opens a connection wait, which isn't what a missing model key should do.

## Providers

| Import                     | Factory                                                                                                                    | API                                       |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `@agentkit/sdk/anthropic`  | `anthropic(model, { effort, thinking, cache, maxTokens, rates, apiKey, baseURL, maxRetries, client })`                     | Messages API, through `@anthropic-ai/sdk` |
| `@agentkit/sdk/openai`     | `openai(model, { effort, thinking, cache, maxTokens, rates, body, apiKey, baseURL, fetch })`                               | Responses API, with `fetch`               |
| `@agentkit/sdk/xai`        | `xai(model, { effort, cache, maxTokens, rates, body, apiKey, baseURL, fetch })`                                            | Responses API at `api.grok.com`           |
| `@agentkit/sdk/google`     | `google(model, { effort, thinking, maxTokens, rates, body, apiKey, baseURL, fetch })`                                      | Gemini `streamGenerateContent`            |
| `@agentkit/sdk/openrouter` | `openrouter(model, { effort, cache, maxTokens, rates, body, apiKey, baseURL, fetch })`                                     | Chat Completions                          |
| `@agentkit/sdk/ollama`     | `ollama(model, { effort, maxTokens, capabilities, body, baseURL, fetch })`                                                 | Chat Completions at `/v1`                 |
| `@agentkit/sdk/compatible` | `openaiCompatible(model, { name, baseURL, apiKey, rates, capabilities, quirks, headers, body, effort, maxTokens, fetch })` | Chat Completions                          |

Only `/anthropic` has a peer dependency, `@anthropic-ai/sdk`, and it loads that package on its first call through a specifier bundlers don't follow. The others use `fetch` and a small reader for server-sent events. In Node a model id loads its subpath on first use; a bundle of the root entry holds every provider's adapter code, but not the Anthropic SDK, so an app that doesn't install it still builds. If it isn't installed, the first call to an Anthropic model fails with "Install @anthropic-ai/sdk to use anthropic:…". A bundled app that does use Anthropic should keep `@anthropic-ai/sdk` in its server's `node_modules` (mark it external), since the bundler leaves that import to run time.

The same option words mean the same thing everywhere:

- `effort` is the default level; an agent's `effort` overrides it.
- `thinking: "summarized"` streams readable thinking where the provider offers it (Anthropic's `display`, OpenAI's reasoning summaries, Gemini's thought summaries). `"omitted"` asks for none: Anthropic sends `display: "omitted"`, and OpenAI and Gemini send no summary request, which is also what leaving it out does.
- `cache` turns on the provider's caching marks or cache key. Default true.
- `maxTokens` caps the reply. Anthropic defaults to 64000; the others use the model's own limit.
- `rates` replaces the catalog's prices, in dollars per million tokens.
- `body` holds fields merged into the request body last. It's typed per provider, so `openai("gpt-6-luna", { body: { safety_identifier: "u1" } })` type-checks and a misspelled field doesn't. For Gemini, `body.generationConfig` merges one level deep. OpenAI's `service_tier` isn't offered, since costs are priced at the default tier.

Azure OpenAI's v1 endpoint works as `openai(deployment, { baseURL, apiKey, rates })`. Anthropic on Bedrock, Vertex or Foundry works as `anthropic(model, { client })` with that platform's client from `@anthropic-ai/sdk`.

### What each option becomes

| Option     | Anthropic                                         | OpenAI and xAI                            | Gemini                                        | Chat Completions                                                        |
| ---------- | ------------------------------------------------- | ----------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------- |
| `effort`   | `output_config.effort`                            | `reasoning.effort`                        | `thinkingConfig.thinkingLevel`                | `reasoning_effort`, or `reasoning.effort` on OpenRouter                 |
| `output`   | `output_config.format`                            | `text.format` with `json_schema`          | `responseFormat.text` on a call without tools | `response_format` with `json_schema`                                    |
| caching    | breakpoints on the tools, system and conversation | `prompt_cache_key` from the thread        | implicit                                      | `cache_control` for Anthropic models on OpenRouter; otherwise automatic |
| `thinking` | `thinking.display`                                | `reasoning.summary: "auto"` (OpenAI only) | `includeThoughts`                             | not offered                                                             |

**Effort a model doesn't take** is rounded down to the nearest level it does take, or up when there is none below. The runtime logs it once at startup through `logger.warn`, naming the agent and model, so one fallback list can mix providers. A model that takes no effort setting gets none.

**Structured output.** OpenAI and Chat Completions servers get a strict schema (every object closed, every property required) when the schema allows it, and a non-strict one when it has optional properties, since strict mode would let the model answer null. Gemini enforces a schema only on calls without tools, because structured output with tools is still a preview there; with tools, the schema goes in the prompt. A schema whose top level isn't an object always goes in the prompt.

**Caching on Gemini.** The adapter uses `generateContent`, which Google now calls legacy in favour of its Interactions API. Google's caching guide says implicit caching applies to Gemini 4, but most of its examples use Interactions, so whether every `generateContent` call gets the cached-input discount isn't confirmed. Gemini's usage reports cache reads but not cache writes, so from 12 January 2027, when Gemini 4 starts charging for cache writes, the computed cost will undercount them.

## History and replay

The stored transcript keeps Anthropic's block shapes, and each adapter converts from them. Three optional fields carry other providers' data:

- `origin` on `thinking`, `redacted_thinking` and `tool_use`: the id of the provider that produced the block. A block without `origin` came from Anthropic, which keeps every run stored before origins existed valid.
- `thinking.signature` holds each provider's opaque reasoning data: an OpenAI or xAI reasoning item's id and encrypted content, OpenRouter's `reasoning_details`, or a Gemini thought signature.
- `tool_use.signature` holds Gemini's thought signature on a function call, or the OpenAI function call item's id.

Each adapter follows the same rules:

1. **Replay only your own.** Thinking and signatures go back only to the provider whose id matches `origin`. Anthropic accepts blocks with no origin or an `anthropic:` origin, since its API drops what another Claude model can't read. Everything else is dropped, never turned into text, so a fallback between providers is safe.
2. **Map tool call ids on send.** Ids that aren't `^[a-zA-Z0-9_-]{1,64}$` are mapped through one deterministic function, so a call and its result still pair up. Stored history doesn't change.
3. **Keep the order.** OpenAI gets one item per reasoning block, call and result; Gemini gets each turn's parts together, with each signature on the part it came with. A function call from another provider gets Google's documented placeholder signature, so Gemini accepts the history.

Within a run, the transcript is append-only, and each file in it is fetched once per run segment, so every call of the segment sends the same content. A run that resumes after a wait fetches its files again; if one can't be read the second time, its note replaces it, which changes the prefix that Anthropic checks thinking against. Between runs, a thread's history is replayed as text, so a thread can change models at any time.

## Errors, stops and refusals

A provider throws `new ModelError(provider.id, message, { status?, retryable?, code?, retryAfter?, cause? })`. `retryAfter` is how long the provider asked callers to wait, in milliseconds, from a `Retry-After` header. `code` is `"model_error"` by default, `"context_window"` when the provider reports a full context as an error, and `"model_refused"` when it reports a refusal as one.

| Provider         | `end_turn`                  | `tool_use`                      | `max_tokens`                      | `context_window`                                               | `refusal`                                                                                                                                               |
| ---------------- | --------------------------- | ------------------------------- | --------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anthropic        | `end_turn`, `stop_sequence` | `tool_use`                      | `max_tokens`                      | `model_context_window_exceeded`, or a 400 "prompt is too long" | `refusal`, with `stop_details`                                                                                                                          |
| OpenAI and xAI   | `completed`                 | `completed` with function calls | `incomplete`, `max_output_tokens` | a 400 `context_length_exceeded`                                | a `refusal` content part, or `incomplete` with `content_filter`                                                                                         |
| Gemini           | `STOP`                      | `STOP` with function calls      | `MAX_TOKENS`, `CONTINUATION`      | an error saying the input is too long                          | `SAFETY`, `RECITATION`, `PROHIBITED_CONTENT`, `BLOCKLIST`, `SPII`, `LANGUAGE`, `IMAGE_*` and a blocked prompt; the category is the reason in lower case |
| Chat Completions | `stop`                      | `tool_calls`                    | `length`                          | a 400 about the context length, or `quirks.contextErrors`      | `content_filter` or `refusal`                                                                                                                           |

Retryable: connection errors, including a stream cut partway; a stream that closes without its finish (no `finishReason` from Gemini, no `finish_reason` from a Chat Completions server, no `response.completed` from OpenAI or xAI), since the text so far may be partial; 408, 409, 429 (except quota errors) and 5xx; OpenAI's `server_error` and overload events; Gemini's `MALFORMED_FUNCTION_CALL`, `MALFORMED_RESPONSE`, `UNEXPECTED_TOOL_CALL` and `TOO_MANY_TOOL_CALLS`; and OpenRouter's mid-stream errors. An error object inside a Gemini stream is judged by its status like an HTTP error. Gemini's `MISSING_THOUGHT_SIGNATURE` fails with a message saying so, since it points at a replay problem. Any other unknown finish throws a `ModelError`. A Chat Completions server known to leave `finish_reason` out can set `quirks: { lenientFinish: true }`.

Gemini's `CONTINUATION` asks the caller to continue with a continuation token, which the adapter doesn't keep, so it ends the reply as `max_tokens`.

What the runtime does with each outcome:

- `end_turn` is the answer. With `output`, it's validated; the model gets the issues and one retry.
- `tool_use` sends the calls through the tool pipeline.
- `max_tokens` and `context_window` end the run as `limit` with that code and keep the partial text. An unfinished tool call is dropped.
- `refusal` passes the same call to the next model in the agent's list. The refused call still counts toward usage and cost. With no model left, the run fails with `model_refused`.
- `pause_turn` sends the turn back unchanged and counts as a step.
- A `ModelError` with `retryable` is retried twice on the same model, after 0.5 s and 1 s, or after its `retryAfter` when that is longer, up to 30 seconds. Then, or for any other error, the next model takes over for the rest of the run. A `context_window` or `model_refused` error isn't retried; it moves to the next model, since a fallback may have a larger window. With no model left, those two end the run as the matching stop would.
- Each retry or switch emits an `error` event with `willRetry: true` and the error's code. Drop the text streamed since the last `step` event.

## Usage and cost

Every provider reports usage with the same meanings: `input` counts prompt tokens neither read from nor written to the cache, `output` every output token with thinking included, and `reasoning` the thinking part of `output` when the provider reports it. OpenAI's and Gemini's input counts include cached tokens, and the adapters subtract them.

Each `done` chunk carries `cost` in dollars, priced by the adapter, because only the adapter sees what the price depends on: OpenAI's rate for prompts over 272K tokens, xAI's from 200K, Haiku 5.5's over 100K, cache reads and writes (OpenAI's 12-hour writes at twice the 30-minute rate), and the cost xAI and OpenRouter report themselves, which is used when present. xAI reports `usage.cost_in_usd_ticks`, in ten-billionths of a dollar. OpenRouter's `usage.cost` is its own charge; with your own provider key (BYOK) the provider's charge comes separately as `cost_details.upstream_inference_cost`, and the two are added. The runtime checks that it's a finite number of dollars and counts it toward `limits.dollars`. Ollama calls cost nothing.

A model with no catalog entry and no `rates` fails with `invalid_config` when its factory is called, so `limits.dollars` always means something. `openrouter()` and `ollama()` don't need rates.

## The catalog

```ts
import { catalog } from "@agentkit/sdk";

catalog.models; // CatalogModel[]
catalog.get("openai:gpt-6.1-terra");
```

```ts
interface CatalogModel {
    id: string; // "openai:gpt-6.1-terra"
    provider: string;
    model: string;
    name: string; // "GPT-6.1 Terra"
    capabilities: Capabilities;
    defaultEffort?: Effort;
    rates: Pricing; // dollars per million tokens, with `above` for a long-prompt rate
    scheduled?: { from: string; rates: Pricing }; // a price change announced ahead
    status: "current" | "older" | "deprecated";
    retires?: string;
    checked: string; // when the entry was checked against `source`
    source: string;
}
interface Capabilities {
    tools: boolean;
    output: boolean; // enforces a JSON Schema answer
    input: ("text" | "image" | "pdf" | "audio")[];
    effort: Effort[]; // the levels it takes
    thinking: "always" | "optional" | "none";
    context: number;
    maxOutput: number;
}
```

The catalog is bundled and never fetched at run time. It covers the current Anthropic, OpenAI, Gemini and xAI models and a few older ones. Gemini 3.8 Flash's doubled prices from 1 January 2027 are in it as `scheduled`, and so is Gemini 4's cache-write rate from 12 January 2027 (1.25 times input), which applies once Gemini's usage reports written tokens.

Startup checks each agent against each model in its list:

| Check                                                                       | Result                          |
| --------------------------------------------------------------------------- | ------------------------------- |
| The agent has tools, subagents or handoffs and the model has `tools: false` | `invalid_config`                |
| The agent has `output` and the model has `output: false`                    | The schema goes in the prompt   |
| The agent's `effort` isn't one the model takes                              | Rounded, with one `logger.warn` |
| The model is `deprecated`, or retires within 30 days                        | `logger.warn`                   |
| The model has retired                                                       | `invalid_config`                |

A provider's `capabilities` come from its catalog entry. Custom providers can set them; any field left out means tools, no enforced output and every effort level.

### Keeping it current

`pnpm catalog:check` compares the catalog with models.dev and OpenRouter's model list and prints each difference: prices, context and output limits, models missing on either side, and models upstream lists that the catalog doesn't. It never changes the catalog. Check each line against the provider's own pricing page, update the entry, and set `checked`. A unit test fails once an entry's `checked` date is more than 90 days old or a model has retired, so stale prices show up in CI.

### Models a scope can use

```ts
const models = await runtime.workspace("acme").models.list({ capability: "tools" });
// also on a person's client
```

`models.list({ provider?, capability?, status? })` returns catalog entries, each with `available` (a key resolves for this scope, from `modelKeys` or the environment) and `roles` (the roles in `createRuntime({ models })` that name it), grouped by provider and cheapest input first. `capability` is `"tools"`, `"output"`, `"image"`, `"pdf"` or `"audio"`.

A settings page can show the available models, offer the others as "add a key", and store the chosen id on the product's agent row for `loadAgent` to read.

## Writing a provider

```ts
interface ModelProvider {
    id: string;
    stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelChunk>;
    capabilities?: Partial<Capabilities>;
}
```

`ModelRequest` carries `system`, `messages` and `tools` in Anthropic's block shapes, plus `toolChoice`, `output`, `effort`, `cache` and `cacheKey`. `toolChoice: "none"` is the closing call at the step limit; the tools stay defined because history refers to them. `output` is sent only when `capabilities.output` is true. `cacheKey` is a hash of the workspace and thread (or run), for providers that route calls with the same key to a warm cache.

Yield `text` and `thinking` deltas, then one `done` with `stop`, `content`, `usage`, `cost` and an optional `refusal`. Set `origin` on any block carrying provider data, and follow the replay rules above.

`providerContract({ make, skip? })` from `@agentkit/sdk/testing` returns the cases every provider should pass. `make(scenario)` returns the provider wired to a fake server for that scenario, and the request bodies it sent:

```ts
import { providerContract } from "@agentkit/sdk/testing";

for (const c of providerContract({ make: (scenario) => fakeServerFor(scenario) }))
    it(c.name, c.run);
```

Each case names a `Scenario`, and the fake behind `make(scenario)` should do this for its first call (later calls answer with plain text):

| Scenario         | The fake                                                                                 |
| ---------------- | ---------------------------------------------------------------------------------------- |
| `text`           | Streams a text answer, then stops.                                                       |
| `tool_call`      | Calls the tool `lookup` once, then answers on the next call.                             |
| `tool_calls`     | Calls `lookup` twice in one turn, with different ids.                                    |
| `closing`        | Answers in text when tools can't be called.                                              |
| `output`         | Answers with JSON `{"answer": "<text>"}`.                                                |
| `refusal`        | Declines to answer.                                                                      |
| `max_tokens`     | Stops at the output token limit.                                                         |
| `context_window` | Reports that the conversation filled the context.                                        |
| `retryable`      | Fails in a way worth retrying, such as an overload.                                      |
| `fatal`          | Fails in a way not worth retrying, such as a bad key.                                    |
| `abort`          | Waits until the signal aborts.                                                           |
| `replay`         | Thinks and calls `lookup`, with `OWN-SIGNATURE` inside its reasoning data, then answers. |
| `sibling`        | As `replay`; the second call sends the first reply back as if a sibling model wrote it.  |
| `dropped`        | Streams part of an answer, then the connection fails.                                    |
| `unfinished`     | Streams part of an answer, then closes the stream cleanly without finishing.             |

The checks: streamed text matches `done`, with valid usage and cost; the tool result reaches the next call; two calls have two ids; structured output parses; refusal, the output cap and a full context map to their stop or error; retryable and fatal errors are marked so; abort stops the stream; replay sends its own reasoning back, drops another provider's and maps foreign tool ids; a sibling model's turn is accepted; and a dropped or unfinished stream is a retryable `model_error`, never an answer. The same descriptions are on `Scenario` in the published types. Every built-in adapter and the scripted model run it.

## Tests

- Each adapter has fixtures in `packages/sdk/src/fixtures/<provider>/`, one stream or error per scenario, served through an injected `fetch` (or a fake Anthropic client). They're written from each provider's documented format, not recorded from live calls. The tests check the request body sent and the chunks produced: stream parsing, tool calls, reasoning replay, structured output, errors and finish mapping, usage and cost.
- The end-to-end test drives the official Anthropic client against a local scripted HTTP stream.
- `pnpm models:live` runs one short tool-using run with a structured answer per provider on its cheapest current model: Haiku 5.5, GPT-6 Luna, Gemini 3.5 Flash-Lite, Grok 4.3, an OpenRouter route (`AGENTKIT_LIVE_OPENROUTER_MODEL`, default `openai/gpt-6-luna`) and a local Ollama model (`AGENTKIT_LIVE_OLLAMA_MODEL`). Each runs only with `AGENTKIT_LIVE=1` and that provider's key set, since the calls cost money.

> **Not built yet:** DeepSeek, Mistral, Groq, Together, Fireworks, vLLM and LM Studio presets; embedders; Bedrock Converse and Gemini on Vertex; Gemini's Interactions API; OpenAI's explicit cache breakpoints; Anthropic's server-side refusal `fallbacks`, `countTokens` and compaction; a `toolInput` chunk for streamed tool arguments. Usage of a stream that fails partway isn't counted.
