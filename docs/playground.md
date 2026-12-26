# Playground

Run the sample order assistant locally with synthetic data.

## Starting it

In the repository, `pnpm playground` starts the demo on `http://127.0.0.1:9413` (set `PORT` to change it). From the installed package:

```ts
import { demo, playground } from "@agentkit/sdk/playground";

const { origin, server } = await playground({ ...demo(), port: 9413 });
```

`playground({ runtime, agent, port })` serves one runtime and one agent name on 127.0.0.1. With no `port` it picks a free one. It returns the `origin` and the Node `server`, so a test can close it. It accepts requests only when the `Host` header matches that origin and any `Origin` header matches too, and serves the page with a strict content security policy. There's no access token, so treat it as a loopback development tool and use only test identities, data and tools.

`demo({ deliver?, store? })` builds a runtime with one agent, `orders`, which has a `lookup` read tool and a `post` send tool, a local scripted model that needs no API key, and `tracePrompts: true`. It returns `{ runtime, agent }`, ready to spread into `playground`.

### The page

- **Speaker switcher**: send as Maya or Lee in the `playground` workspace. Each speaker gets their own client and their own private `demo` thread, which is how speaker isolation is tested.
- **Chat**: the thread's messages, and a message box that posts through the web chat handler.
- **Wait cards**: approve or decline an approval, or answer a question, as the chosen speaker. The card shows the stored tool input.
- **Run trace**: pick any of the speaker's runs and expand each stored event, including `prompt` events with the system prompt and messages sent to the model. Text from a model call that was retried is dropped from the trace.

The page is served by the same web handler that hosts use, `handler(runtime, "web", { trace: true })`, plus a `/state` route that lists the speaker's messages, open waits and runs.

## Tests

`tests/e2e/sdk-playground.e2e.test.ts` drives the demo in Chromium: it reviews an order, inspects the trace and checks that speakers are isolated.

> **Not built yet:** tests for a shared thread with two speakers, a subagent, and saving a session as a test.
