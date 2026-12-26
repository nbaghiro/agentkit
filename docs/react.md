# React chat

Run `pnpm example webchat` to exercise two messages and one thread locally. The [example](../examples/webchat.ts) links a headless session directly to a Fetch handler. In an application your server and browser are separate.

## Server

Register the agent and web channel once. The following fragment assumes an existing `assistant` and a function `authenticate` that validates a session and returns the authorized workspace and user or `null`.

```ts
import { createRuntime } from "@agentkit/sdk";
import { handler, web } from "@agentkit/sdk/channels";

const runtime = createRuntime({ agents: [assistant], channels: [web()] });
const chat = handler(runtime, "web", {
    agent: assistant,
    identify: async (request) => authenticate(request),
});
```

Mount `chat` at `/api/chat` and strip that prefix before passing the Fetch request to the handler. Preserve query parameters, session headers, response headers and the streaming body. For example, `POST /api/chat/messages` reaches the handler as `POST /messages`. Apply your normal origin, CSRF and rate-limit controls.

## Browser

Install React and its types for TypeScript. Import only the browser entry point in client code.

```tsx
import { Chat } from "@agentkit/sdk/react";

export function Support({ sessionId }: { sessionId: string }) {
    return <Chat key={sessionId} url="/api/chat" />;
}
```

Use an opaque UI key that changes when the authenticated identity changes. Never put a session credential in a React key. The component includes styles, message rendering and built-in review widgets. Supply `thread` to resume a known conversation. Use `useChat` for a custom view or `createChatSession` outside React.

The server returns the thread in the `agentkit-thread` header. If events arrive together at the end, check for a buffering proxy. Stopping the client stream leaves the server run active. The [web protocol](channels.md#the-web-channel) documents message, action, replay and wait routes. The [browser test](../tests/e2e/sdk.e2e.test.ts) covers a dropped stream and a reviewed write.
