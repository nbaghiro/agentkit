# The run engine

The engine is the loop that turns a message into a reply: call the model, run its tool calls, feed the results back, repeat. Everything else in the SDK hangs off it.

## A pure loop, run in two places

The loop is written once, as a pure function in `engine.ts`:

API shorthand

```text
step(state: State, input: EngineInput, limits?: Limits): { state: State; command: Command }
```

It never does I/O. It reads what happened and says what to do next. The runtime carries out each command, and runs the same loop in both places:

- **In-process** (no `durable`): in the process that started the run, with plain async calls. No infrastructure.
- **Durable** (`durable: temporal(...)`): inside the `execute` activity on a worker. Temporal holds only ids and the scope; the engine and its state stay in Node and in the store (see [durable.md](durable.md)).

`step` is internal: it isn't exported from `@agentkit/sdk`.

`State` is plain JSON: the transcript so far (`messages`), the calls still to run (`pending`), the results collected for the current batch, the step count, usage, cost and which model in the agent's list is in use. It lives in the run record, which the runtime saves at each checkpoint, after every model and tool call. Without `durable`, a run that is _waiting_ survives a restart; a run that is _mid-call_ ends as `failed` with code `interrupted` once a runtime that can resolve its agent starts with the same store (see [durable.md](durable.md)).

### Inputs and commands

| Input                          | Comes from                                                                  |
| ------------------------------ | --------------------------------------------------------------------------- |
| `started`                      | a new run, or one resuming after a wait                                     |
| `modelDone { response, cost }` | the model call finished (streamed chunks were already emitted as events)    |
| `toolDone { output, error }`   | the first pending call finished, ran with an error, was blocked or declined |
| `retry { text }`               | the answer didn't match `output`; the text tells the model what to fix      |
| `stop`                         | the run was stopped                                                         |

| Command                                   | The runtime does                                                                                                                          |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `callModel { answer }`                    | streams one model call, emitting `text`, `thinking` and `step` events. With `answer: true` it is the closing call: `toolChoice` is `none` |
| `checkCall { call }`                      | sends the first pending call through the call pipeline: run it, open a wait, or block it                                                  |
| `finish { status, text, code?, detail? }` | ends the loop with `done`, `limit`, `failed` or `stopped`                                                                                 |

## One run, step by step

1. **Admit.** Read the scope bound at startup or by `runtime.for({ workspace, user })`, carried with the run even when queued. Resolve the agent from `agents` by name or through `loadAgent(name, scope)`. Call `createRuntime({ canRun })`, then each plugin's `beforeRun`; a refusal ends the run as `stopped`. Emit `start { model }`.
2. **Build the request.**
    - system: the agent's instructions, recalled memories (marked as data, never instructions), the shared-thread note naming the current speaker in a top-level run, then each plugin's `prompt.system`, and the output schema's description for a provider without structured output. It is built once, when the run first calls a model, and kept with the run, so every call sends the same system prompt, a resumed one and the closing call included. That keeps prompt caching working.
    - after the newest user turn: each plugin's `prompt.turn` text and, on a closing call, the note that tools are no longer available. These stay in the run's history.
    - tools: the agent's and its plugins' tools, the memory tools its `memory` settings turn on, `ask_<name>` for each subagent, and `handoff` in a top-level run in a thread. A tool whose `connection` has no credential is still listed; calling it opens a connection wait.
    - history: the thread's most recent messages (`history.recent`, default 40) that fit in `history.chars` (default 100,000 characters), never starting on a reply. In a shared thread each person's message is JSON with its author (see [threads.md](threads.md)).
    - the new turn: the input.
3. **Check limits** before each model call: `steps` (model calls) and `dollars` (spent so far). `time` runs as a timer over the whole segment. If one is hit, see Limits below.
4. **Call the model** (`callModel`). The transcript is append-only within a run: the response content is added exactly as returned, thinking blocks included, which is what preserved thinking requires.
5. **Read the stop reason.** Empty text blocks are dropped from the response before it joins the transcript, and a reply left with no content isn't added at all, since the API refuses an empty assistant turn. A retry note after such a reply joins the newest user turn.
    - `end_turn`: validate `output` if the agent has a schema, run `guardrails.beforeReply`, then finish with `done`.
    - `tool_use`: queue every call. Each goes through the call pipeline ([tools.md](tools.md)) and ends as _run_, _wait_ or _block_.
    - `max_tokens` or `context_window`: drop any unfinished call and finish with `limit`, code `max_tokens` or `context_window`, keeping the partial text.
    - `refusal`: finish with `failed`, code `model_refused`, keeping the partial text; the message names the category.
    - `pause_turn`: call the model again with the turn unchanged.
6. **Run the calls**, one at a time, in the order the model made them. A call decided _run_ runs; _wait_ opens a wait and the run pauses; _block_ gets an error result with the reason, which the model sees.
7. **Collect results.** Each finished call passes `guardrails.afterTool`, then `toModel`, then a size cap (32,768 characters to the model, with a note saying how much was cut; the full output stays in the event). When every call in the batch has a result (including waited ones, once answered), append one `tool_result` message and go back to step 3.
8. **Finish.** Store the result, emit `done`, release the thread so its next queued run can start, and put the reply in the outbox when the runtime has `deliver`.

While any wait is open and nothing else is running, the run's status is `waiting` and `run.result` resolves with `status: "waiting"`, so a web request can return straight away. Answering the wait continues the same run.

> **Not built yet:** a records block in the new turn (open waits, plugin context, arrivals), thread summaries, and memory learning after a run.

## Limits

`limits: { steps, dollars, time, onLimit }` on the agent, all optional. Defaults: 20 steps, no dollar cap, 10 minutes, `onLimit: "answer"`. `steps` counts every model call, so `steps: 20` means at most 20 calls.

- `onLimit: "answer"` (default): once there has been at least one tool round, the last allowed call is the closing one. Its tools stay defined, since the history refers to them, but `toolChoice` is `none`, and the model is asked to summarize what it did and what is left.
- `onLimit: "stop"`: every allowed call may use tools; the run finishes when they run out.

Either way `status: "limit"` and `code` names which limit: `step_limit`, `cost_limit` or `time_limit`. The dollar limit is checked after each call, so one call can overshoot it; an answer that crosses it is still `done`. A subagent shares its parent's steps and dollars. An agent called from a workflow gets its own limits per `ctx.agent` call, which `ctx.agent(agentOrName, task, { limits })` can replace.

## Errors

| What fails                                                        | What happens                                                                                                                                                                               |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Model: rate limit, overload, 5xx before streaming                 | `anthropic()` uses the Anthropic client's own retries (3 by default)                                                                                                                       |
| Model: a retryable `ModelError`                                   | Retried twice on the same model with backoff, then the next model in the agent's `model` list. Each attempt is an `error` event with `willRetry`; drop text streamed since the last `step` |
| Model: any other error                                            | The next model in the list, or the run fails with code `model_error` and a message naming the provider                                                                                     |
| Model: context too long                                           | The run ends as `limit` with code `context_window`                                                                                                                                         |
| Tool input fails its schema                                       | The model gets the issues (`Invalid tool input: id: expected number`) and can call again                                                                                                   |
| Tool throws `ToolError`                                           | The message goes to the model as an error result; the run continues                                                                                                                        |
| Tool throws anything else                                         | Read tools and `retry: true` tools are tried up to 4 times. Then the model gets "Tool failed" and the error goes to the `logger`                                                           |
| Tool times out (`timeout`, default `"60s"`)                       | The call's `signal` aborts. The model is told a non-read tool may still complete. A tool that ignores the signal keeps running, and the logger hears when it settles                       |
| A decision hook throws (`beforeTool`, `afterTool`, `beforeReply`) | The call, output or reply goes to a person for review; the logger gets the error                                                                                                           |
| `beforeRun` or `canRun` throws                                    | The run ends as `stopped`; the logger gets the error                                                                                                                                       |
| Anything else in the run                                          | The run fails with the `AgentkitError` code and message, or `internal` with only the error's class name; the logger gets the error                                                         |

> **Not built yet:** compaction on a full context.

## Stopping

`run.stop(reason?)` aborts the model stream and every running tool's `signal`, cancels open waits, and finishes with `status: "stopped"`. A `canRun` or `beforeRun` refusal also ends as `stopped`.

## Subagents

An agent's `subagents` appear to the model as tools named `ask_<name>`, with input `{ task: string }` and the subagent's `description` (or "Delegate to <name>").

- The child is a separate run with `parent` set. Its events stream into the parent's, marked by `parent`.
- The guardrails of every agent above it apply to its tool calls as well as its own. It never gets more than the agent that called it.
- It shares the parent's budget: its steps and cost count against the parent's limits. When the parent answers on a limit (the default), one step is held back, so the parent can still write its closing answer.
- Its task arrives as plain text, without the shared-thread framing a person's message gets, since it comes from the parent agent.
- If the child waits, the parent waits too. Answering the wait continues the child, whose result then returns to the parent.
- The model picks only the task. The child's `workspace`, `user` and thread come from the parent, never from the model's input.
- Delegation is at most four levels deep, and an agent can't delegate to itself or to an agent above it; either throws `invalid_config`.
- Calls in one turn run one at a time, in the order the model made them, subagent calls included. The engine holds one pending call at a time, and each call checkpoints before the next, which keeps a resumed run simple to replay.

> **Not built yet:** running read calls in parallel.

## Handoffs

`handoffs: [writer, person("support-team")]` adds a `handoff` tool, offered in a top-level run in a thread, with input `{ to, note }`: `to` names one target.

- To an agent: the run finishes with `done`, a `handoff { to, note }` event is emitted, the note is added to the thread, and the thread's holder becomes that agent. The next run started in the thread by agent name goes to it.
- To a person or team: the same event and note, and the thread is marked as handed off. The product decides how to notify people (a Slack mention, an email). Channels then record messages in that thread without starting a run.

## Typed output

With `output: schema`, every call carries the schema: as structured output when the provider supports it, otherwise described in the system prompt. Fenced JSON is accepted. The result's `output` is the validated value, typed by the schema. If it doesn't validate, the model gets the issues and one more try (it counts as a step), then the run fails with code `invalid_output`. Without a schema, `output` is the reply text.

## Tests

- **Unit:** `engine.test.ts` tests `step` directly with tables of inputs and expected commands. No model, no clock.
- **Runtime:** `runtime.test.ts`, `safety.test.ts`, `events.test.ts` and `loading.test.ts` run agents through the runtime with `scriptedModel`, on the memory store and, where it matters, on Postgres.
