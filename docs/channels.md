# Channels

> Everything below describes what `@agentkit/sdk/channels` and `@agentkit/sdk/react` do now, except the sections marked **Not built yet**.

A channel connects the runtime to a place where people talk. It reads the platform's webhooks into messages from known people, and it sends what runs produce back to the platform. Slack, Linq (SMS and iMessage) and the web are built in, and you can write your own against the same `Channel` interface.

```ts
import { createRuntime } from "@agentkit/sdk";
import { handler, linq, slack } from "@agentkit/sdk/channels";

const runtime = createRuntime({
    agents: [support],
    channels: [
        slack({ token: env.SLACK_BOT_TOKEN, secret: env.SLACK_SIGNING_SECRET }),
        linq({ token: env.LINQ_TOKEN, secret: env.LINQ_WEBHOOK_SECRET, batch: "3s" }),
    ],
    approvalLinks: { url: "https://app.example.com/approve", secret: env.LINK_SECRET },
});

app.post("/slack/events", (req) => handler(runtime, "slack", { agent: support, identify })(req));
app.post("/linq/events", (req) => handler(runtime, "linq", { agent: support, identify })(req));
app.all("/chat/*", (req) => handler(runtime, "web", { agent: "support", identify: session })(req));
```

## Mounting: `handler`

`handler(runtime, name, options)` returns a Fetch handler, `(request: Request) => Promise<Response>`, for one registered channel. It replaces `webchatHandler`, `slack(runtime, ...)` and `linq(runtime, ...)` from the earlier 0.1.0 previews; [upgrading.md](upgrading.md) lists what changed. The channel functions (`slack()`, `linq()`, `web()`) return plain values that you register with `createRuntime({ channels })`, and `handler` mounts them. A name that isn't registered throws `invalid_config`, except `"web"`, which works without a registered web channel. The options' type follows the name: `"web"` takes the web options below, and any other name the webhook options. Passing `replies` or `receipt` to the web handler throws `invalid_config`.

For webhook channels the options are:

- `agent`: an agent, a name, or a function that gets the message (`{ scope, channel, team, sender, place, thread, audience, text, files }`) and picks one.
- `identify({ channel, team, sender, place, request })`: turns the platform's sender into `{ workspace, user }`, or null for someone you don't know. `channel` is the channel's name, such as `"slack"`; the conversation is in `place` (`place.conversation` on Slack, `place.chat` on Linq). Someone you don't know is answered 200 with `{ ok: false, error: "Unknown identity" }`, so the platform doesn't count a failed delivery or retry it, and is logged once per sender. An identity without a non-empty `user` is refused the same way and never falls back to a workspace client.
- `replies`: your own wording for `help`, `stopped`, `started`, `unsupported`, `already` and `needsButton`.
- `receipt(receipt)`: optional, gets the platform's delivery and read reports (`{ channel, message, status, key?, reason? }`). If it throws, the handler answers 500 so the platform sends the report again.

Each webhook request goes through the same steps:

1. Read at most 1 MB of body (413 above that), before any signature check.
2. `channel.verify`: Slack's v0 HMAC, or the Standard Webhooks signature Linq sends, both with a five-minute clock window. A bad or missing signature gets 401.
3. `channel.parse` turns the body into events: messages, wait answers, button presses, reactions and receipts. Parsing has no side effects on the platform: Slack's "Ask for changes" modal opens only after `identify` and the wait checks pass. Bot messages, edits and other apps' events give no events. Slack sends a mention in a channel twice, as `message` and as `app_mention`; the `message` copy is dropped, so the run starts once and the model reads the text once. Mentions therefore need the `app_mention` subscription. Slack's URL check is answered directly.
4. `identify`, then a receipt claim per person and event id. A retry of a handled event answers 200 and starts nothing; a retry while the first attempt is still in hand gets 503. Claims older than 60 seconds are taken over, and receipts expire after three days.
5. Route the event and answer 200 once a run is accepted (saved, for a durable runtime), so Slack gets its answer inside three seconds. The reply goes out later through the channel's `send`.

An event that can never be accepted (the wait is gone or isn't theirs, a click from another conversation, a thread that belongs to another channel, invalid input) is recorded once and answered 200 with `{ ok: false, error: "Event not accepted" }`, so the platform stops retrying it. Any other failure releases the claim and answers 500, so the platform delivers the event again.

## Threads belong to a channel

A thread records the channel that started it and where it lives on that platform: `{ channel: "slack", place: { team, conversation, thread? } }`, `{ channel: "linq", place: { chat } }` or `{ channel: "web", place: { thread } }`. The handler creates the thread with that home on its first message (`Store.open`), and every delivery reads the home from the thread record. The ids are still `slack:<team>:<channel>:<thread_ts or dm>`, `linq:<chat>` and `web:<thread>`, but nothing parses them to decide where to send, except for threads a 0.1.0 handler created before threads kept their home.

The rules that follow from this:

- A handler only enters its own channel's threads. A click, press or message that names another channel's thread is refused.
- Your own `run` and `threads.add` may continue a person's own private channel thread, and the reply goes to that thread's channel. They can't start a thread under a channel's name (the registered names plus `slack`, `linq` and `web`), and can't enter a shared channel thread. A run that breaks this fails with `invalid_input` before it starts.
- A delivery whose run came from one channel but whose thread belongs to another is refused, logged and kept as dead.
- **Cross-channel threads.** `handler(runtime, "web", { threads: "own" })` lets the web page continue any private thread of the person's, such as their SMS conversation. The run records `via: { channel: "web", place }`, so its reply goes back to the page and not by SMS. Without `threads: "own"`, a page that names `linq:chat` gets its own thread `web:linq:chat`.

## What a message becomes

What a run produces is drawn as parts: `text`, `file`, `status` and `widget`. A reply is text, an open wait is one of the built-in widgets, a settled wait is the `settled` widget, and a tool or agent can show its own widget (see [Widgets](#widgets)).

Each channel draws parts for its platform. For a widget it takes the first of:

1. Your renderer for that widget on that channel, from `createRuntime({ renderers: { slack: { approval: ... } } })`.
2. The channel's own renderer, such as Slack's Block Kit approval card.
3. The widget's layout, drawn by `channel.layout` where the channel can draw layouts.
4. The widget's required text, filled from its data.

A renderer returns a string (sent as text), `{ native, text? }` for the platform's own payload, or nothing to pass to the next step. A native payload that carries an action the widget doesn't allow, such as an approve button for another wait, is dropped with a warning and the next step is used. Renderers are for widgets only; a channel converts reply text with its own `text(markdown, ctx)` when it defines one.

Text is converted per channel: Markdown to Slack's mrkdwn, or to plain text for SMS. Values filled into widget templates are escaped for the platform, and Slack special mentions (`<!channel>`, `<!here>`, `<!subteam^...>`) in model text are escaped everywhere, including streamed text and Markdown links: a link keeps its URL only for `http`, `https` and `mailto`, and any other link becomes its label. User and channel mentions (`<@U1>`, `<#C1>`) pass through, and a URL may hold balanced parentheses. A run that fails tells the person a fixed line for its error code, such as "Something went wrong. Please try again.", never the provider's own message, which stays in your logs.

### Built-in widgets

The runtime builds their data from the wait and the agent's name, never from model text.

| Widget       | When                                                            | Text form                                                                               |
| ------------ | --------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `approval`   | An approval wait opens                                          | "helper wants to use post." and how to answer                                           |
| `question`   | `ask_user` asks a question                                      | The question                                                                            |
| `choices`    | `ask_user` passes `options` (up to 10)                          | The question with its options in brackets                                               |
| `connection` | A tool's account isn't connected                                | What needs connecting                                                                   |
| `settled`    | A wait is approved, declined, answered, expires or is withdrawn | The outcome, such as "Approved." The person's id stays in the data (`by`), not the text |

How an approval can be answered depends on how the answer arrives:

- **A typed YES or NO** in a private chat answers the single open approval in that thread, but only for `read`, `write` and `send`. For `pay` and `delete` a typed YES is refused with "This request can't be approved by text. Use the link in it, or answer it in the app." On a private channel with no buttons, such as SMS, the text form carries a signed link when `createRuntime({ approvalLinks })` is configured, or asks the person to answer in the app.
- **A button** answers any approval, including `pay` and `delete`. A Slack click arrives signed by Slack with the person's own user id, so it carries a verified identity in a way a typed word in a text thread doesn't. The text limit applies only to typed replies. A channel with buttons never gets a signed link: on Slack everyone in a channel can read a message's text and blocks, and a link would let any of them answer as the requester.

Slack's card has Approve, Decline and Ask for changes buttons. Ask for changes opens a modal once the click passes the checks below, and its note declines the wait with that reason; a channel that can't ask declines with "Changes were asked for". A click in a DM thread answers the wait in that thread. A settled wait edits the card it replaces, on channels that can edit, and a card Slack won't edit any more (deleted, say) is posted again.

A button or keyword only names a wait and a verb. The runtime's usual checks decide whether that person may answer that wait, in that conversation.

### Signed links

`createRuntime({ approvalLinks: { url, secret } })` signs links for waits that need them. The secret must be 16 or more characters. A link is `<url>#wait=<id>&token=<token>`: the token is an HMAC-SHA256, tagged for approval links, over the wait, the person and an expiry equal to the wait's. Both sit in the URL fragment, which browsers don't send to servers, so they stay out of access logs and `Referer` headers. Your page reads the fragment and calls the web handler: `GET /waits/<id>` with the token in an `agentkit-link` header returns the wait as a widget (including the tool's input, which the person needs to see), and `POST /waits/<id>` with `{ verb, token }` answers it as that person. A token for another wait, a changed token, an expired one or a token in the query string gets 401.

## Sending

The outbox calls the channel's `send` for every reply, wait, settled wait and widget in a thread the channel owns, and for its notices (the replies to STOP, HELP and the like). `deliver` stays as an escape hatch for everything else: threads no registered channel owns, and items of a channel you post yourself (they carry `channel` and `place`).

- Each send has a stable key (`<run>:<seq>`). Linq gets it as the idempotency key, so it drops a repeat, and Slack gets it as message metadata. What each send produced is recorded per run, and a recorded send isn't posted again. When a send is tried again, Slack looks for parts it already posted by that metadata and posts only the rest, so a crash between Slack accepting a message and the record doesn't post the whole reply twice.
- A run's items go out in order. One that fails or is held holds back the items after it, and a newer run in the same thread waits for the older run's items. An item kept as dead no longer holds anything back.
- A send that fails is tried again after 30 seconds, then twice as long each time up to an hour, and kept as dead after 10 attempts. A channel can say more: `ChannelError` with `kind: "opted_out"` or `"rejected"` is not tried again, and `"rate_limited"` with `retryAfter` is tried again after that many seconds. An edit the platform rejects is sent as a new message instead.
- **Opt-out.** A channel that sets `capabilities.optOut` reads STOP, START and HELP from whole messages: the carrier words by default (`carrierKeywords`: STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, OPTOUT and REVOKE; START and UNSTOP; HELP and INFO), or its own lists in `keywords`. Case, spaces, hyphens and trailing punctuation are ignored. Linq sets `optOut`; Slack and the web don't, so STOP there is an ordinary message. Consent is stored per person per channel, under the same `channel:<name>:consent` key earlier versions used for Linq, so people who opted out before stay opted out. After STOP, nothing but that channel's own notices reaches the person on that channel until START (or YES). STOP on one channel doesn't silence another. The runtime refuses the send before it reaches the channel, and Linq's `send` refuses it too. STOP also turns off a typing indicator a run left showing. Linq gets `override_optout` only on the answers to STOP and HELP. `optedOut(runtime, scope, channel)` reads the state for one channel.
- **`beforeSend(message, scope, place)`** is called before each reply, wait, settled wait or widget goes to a channel. `message.channel` names the channel and `message.kind` says which of the four it is, so quiet hours can apply to SMS only. Return `"send"`, `"drop"` or `{ holdUntil: Date }`. A hold doesn't count as a failed attempt; a `holdUntil` that isn't a valid date is logged and counts as one. Notices aren't held. With `beforeSend` set, replies aren't streamed and typing isn't shown, so nothing shows early.

### Streaming and typing

While a run goes, the runtime shows it on the thread's channel:

- **Slack** streams natively with `chat.startStream`, `appendStream` and `stopStream` inside a thread, and the final reply edits the streamed message with `chat.update`. Slack needs a recipient to stream in a channel, so the place of a channel thread keeps `user`, the person whose message started the thread, and the stream names that person and the workspace. Outside a thread, or if streaming fails, it posts and then edits at most once a second. `slack({ stream: "edit" })` always posts and edits, and `stream: false` sends once at the end. Text that arrives while a call to Slack is out is sent with the next call, and a 429 pauses streaming for as long as Slack asks. A final reply longer than one message edits the streamed message with its first part and posts the rest. An approval card or a tool's widget is posted as its own message, so the streamed text stays. Each model call's text starts a new paragraph.
- **Linq** shows the typing indicator from the start of each run segment until the reply is sent.
- **Web** streams parts over SSE (below).

When a model call starts over (`error` with `willRetry`), the text shown so far is replaced. Streaming happens in the process that runs the model; a durable worker in another process doesn't stream. The streamed message is recorded as soon as it exists, and while it is open (for up to two minutes) another runtime's outbox sweep leaves the reply for the runtime that is streaming it, so it edits the message instead of posting a second one.

### Batching

`linq({ batch: "3s" })` waits for a quiet window so quick texts become one turn. Off by default. Each text is kept in the store and the window restarts; when it closes, one run starts with the texts joined and the files together. Keywords, YES and NO, and answers to an open question aren't batched. The window is an in-process timer that `runtime.close()` clears. Texts stay in the store until a run starts with them: texts waiting when a runtime stops, or whose run fails to start, are picked up by the person's next text.

### Files

A message's files become part of the run's input: `client.run(agent, { text, files })`, where each file is `{ name, mime, url?, id?, size? }` (up to 10). The thread keeps the file references, not the bytes. The runtime fetches each file once per run segment, through the channel it came from (Slack and Linq need their own tokens and fresh links), and passes it to the model as an image or a PDF when the model's `capabilities.input` takes it, up to 10 MB. A file whose stated size is larger isn't fetched, and reading stops at 10 MB otherwise. A file the model can't read becomes a short note in the text, such as "[a.zip (application/zip) was sent, but this model can't read it]", and a message with only files sends no empty text. The Anthropic, OpenAI Responses, Gemini and OpenAI-compatible adapters each map the file block.

Slack's bot token goes only to `https://files.slack.com` (or the origin of your `slack({ url })`), and a redirect to any other host is refused. A file URL from your own code is fetched only over https from a public address, checked again at each of up to three redirects.

### Receipts and reactions

Linq's `message.delivered`, `message.read` and `message.failed` events reach `handler(..., { receipt })` with Linq's message id, the send's key when Linq echoes it, and the failure reason. Slack reactions are recorded in the thread as "Reacted with :tada:", including reactions to a reply inside a thread. Linq reactions aren't read, because their webhook format isn't confirmed.

## The web channel

`handler(runtime, "web", { agent, identify, trace?, threads? })`, where `identify(request)` turns your session into `{ workspace, user }` or null.

- `POST /messages` with `{ thread, text }` starts a private run in `web:<thread>` (or in the person's own thread with `threads: "own"`). With `Accept: text/event-stream` it streams the run and names the thread in the `agentkit-thread` header; otherwise it answers `{ run, thread, result }`.
- `GET /events?run=<id>&after=<seq>` streams stored events after the cursor (`after` or `Last-Event-ID`) and stays open until the run is done or waits.
- `POST /waits/<id>` with `{ verb: "approve" | "decline" | "answer", value?, reason? }` (the earlier field name `action` is still read), and `GET /waits/<id>` with an `agentkit-link` header for signed links.
- `POST /actions` with `{ thread, widget, action, value? }` presses a widget's button. Only actions the widget declares are accepted, and the press reaches the agent as the person's message.
- The stream carries parts: `start`, `text` (`delta`), `status` (a tool call or handoff), `widget` (`name`, `id`, `data`, `text` and the filled `card`), `step`, `error` with `willRetry`, and `done`. Waits arrive as widgets, without signed links. Errors carry the fixed line for their code, not the provider's message. Subagent events stay on the server, apart from their widgets. `trace: true` sends the raw run events instead, which the playground uses.
- Bodies over 256 KB get 413. Invalid input or scope answers 400, a missing wait or resource 404, a conflict 409, and anything else 500 after logging.

## Widgets

API shorthand

```text
import { card, tool, widget } from "@agentkit/sdk";

const order = widget({
    name: "order",
    data: z.object({ id: z.number(), status: z.string() }),
    text: "Order {id} is {status}.",
    layout: card({
        title: "Order {id}",
        fields: [["Status", "{status}"]],
        buttons: [{ label: "Cancel order", action: "cancel" }],
    }),
});

const lookup = tool({
    name: "lookup",
    description: "Look up an order",
    input,
    effect: "read",
    show: order,
    run: ...,
});
```

- `text` is required: a template filled from the data, used where a channel has no cards. `{a.b}` reads a path, a path through a list joins the values with ", ", and `{{` and `}}` are literal braces.
- `layout` uses a small catalog: a card with an optional title and a body of `text`, `fields`, `list` (`{ each, item }`), `image` and `buttons`. A button has a `url`, or an `action` and an optional `value`; `each` repeats it per list item. `card({ title, text, image, fields, list, buttons })` builds one in the usual order.
- URLs filled from data keep only `http` and `https`; an image or link button with any other URL is left out, here and in the React `CardView`. A value inside a URL, such as `https://shop/x?id={id}`, is encoded, so it can't add parameters. A template that is a whole field, such as `"{link}"`, takes the value as it is. An image URL is fetched by every viewer's browser (on Slack, by Slack), so an image filled from model output can send data to whoever controls that URL; fill images from your own data.
- `data` is an optional Standard Schema that checks the data before it is shown. It must check synchronously; data that fails is logged and not shown.
- `tool({ show })` shows the tool's output after each successful call. `agent({ output, show })` shows the agent's validated output, and its reply's text isn't sent separately; an agent with `show` but no `output` throws `invalid_config` at startup. The output's type comes from `output` (or the tool's `run`), never from `show`, and a widget without `data` fits any output.
- Each show is a `widget` event (`name`, `data`, `callId?`), delivered through the outbox like replies. Widgets of agents in `agents` and their tools are known at startup; list widgets of agents from `loadAgent` in `createRuntime({ widgets })` so a restarted runtime can still draw them.
- A button press that isn't a wait answer reaches the agent as the person's message, `Pressed "Cancel order" on order`, and goes through guardrails like any message. Slack sends presses through `block_actions`, and the web through `POST /actions`. Only actions the widget declares are accepted.
- Model text never defines a widget: the names, layouts and buttons come from your code.

## Writing a channel

```ts
import { carrierKeywords, channel, ChannelError } from "@agentkit/sdk/channels";

const pager = channel<{ to: string }>({
    name: "pager",
    capabilities: {
        format: "plain",
        maxChars: 160,
        maxButtons: 0,
        layouts: false,
        edit: false,
        stream: false,
        receivesFiles: false,
        typing: false,
        optOut: true,
    },
    keywords: { ...carrierKeywords, stop: [...carrierKeywords.stop, "arret"] },
    verify: async (request, body) => checkSignature(request, body),
    parse: async (request, body) => [/* Incoming events */],
    thread: (place) => place.to,
    send: async (message, place, ctx) => ({ ids: [await page(place.to, message.text, ctx.key)] }),
});
```

`channel()` checks the definition at startup: a name of lowercase letters, digits and dashes, complete capabilities (including `optOut`), and the methods the capabilities promise (`edit` for editing or edit streaming, `stream` for native streaming, `typing`, `layout`). A channel that draws native payloads (`layouts: true` or `renderers`) must also give `actions(payload)`, which lists the actions a payload carries, so a renderer can't add one. Other optional members are `edit`, `typing`, `stream`, `file`, `text` (its own Markdown conversion), `renderers` and `batch` (`"500ms"`, `"3s"` or `"1m"`). A channel with `optOut: true` may also give `keywords: { stop, start, help }`, each a list of words; `keywords` without `optOut` is refused. `parse` returns messages as they are; the handler reads keywords from their text. `send` gets the drawn message (`text`, `parts`, `key`, `channel`, `kind`, `keyword?`, `audience`, `agent`), the place, and `{ key, scope, signal, optedOut, retry }`; it should use `key` to stay idempotent, check what an earlier attempt sent when `retry` is true, and throw `ChannelError` for failures it can name. `placeOf(channel, item)` reads a `Delivery`'s place typed for that channel.

`channelContract({ make })` from `@agentkit/sdk/testing` returns the cases the built-in channels pass: a complete definition, a forged signature refused, a message read with its place and a stable thread, text sent with ids, and every built-in widget drawn with only its own actions (a channel that draws native parts without `actions()` fails it). Run them with `for (const c of channelContract({ make })) it(c.name, c.run)`.

## React: `@agentkit/sdk/react`

React is an optional peer dependency; nothing else in the SDK needs it.

- `useChat({ url, thread?, fetch?, headers? })` is the headless hook over the web handler. It returns `{ state, thread, send, answer, press, stop }`. `answer` follows the resumed run from its stored events, so the rest of the reply arrives a step at a time rather than as it streams, and `press` calls `/actions`. A stream that drops before the run is done is picked up again from the last event seen, up to three times. Sending while a reply streams settles the earlier reply where it stopped. Passing a different `thread` starts the chat over on that thread. An "Ask for changes" button answers as a decline. The state is folded by `chatReducer`, which is exported and pure: assistant text, status lines and widgets in arrival order, a widget with the same id replacing the earlier one, and text since the last `step` dropped when a model call starts over.
- Unstyled primitives: `MessageList`, `Message`, `Status`, `ErrorLine`, `WidgetView`, `CardView`, `Composer` and `RichText`.
- `<Chat url theme components widgets />` is the styled chat. `theme` sets the `--ak-*` brand tokens, `components` replaces primitives, and `widgets` maps a widget name to your component, which gets `{ data, text, card, answer, press }`. Built-in approval and question widgets have their own components; other widgets draw their card, or their text.

## Tests

- `packages/sdk/src/channels.test.ts`: the handlers end to end with a stand-in platform: Slack verification and sends through the outbox, retries and receipts, Linq keywords, opt-out on a custom channel with its own words and kept per channel, YES for send effects, signed links for paying, opt-out enforced at send, web identity, cursors and parts, Slack clicks scoped to their conversation with the card edited when settled, thread ownership and `threads: "own"`, and refused cross-channel deliveries.
- `packages/sdk/src/channel-kit.test.ts`: text conversion and bubbles, keywords, widgets and templates, signed links, `channel()` checks, the render ladder, Slack and Linq parsing, sending and error mapping, live streaming and edits, and the channel contract against Slack and Linq.
- `packages/sdk/src/channel-flow.test.ts`: native streaming, typing, `beforeSend`, tool and agent widgets on Slack and the web, presses, files to the model and per adapter, batching, receipts, reactions and choices.
- `packages/sdk/src/react/*.test.ts(x)`: the reducer, SSE parsing, the session against a fake fetch, and rendering with `renderToString`.

The e2e suites run a real `createRuntime` with the scripted model against the fake Slack and Linq servers in [test support](../tests/support), over local HTTP on ephemeral ports. The fakes sign their webhooks as the platforms do, check the bot token or API key on every call, and record each call so a test can read what was sent. `pnpm test:sdk` runs them with the unit tests.

- `tests/e2e/sdk-slack.e2e.test.ts` (memory store): a mention streams its reply natively and ends with the final text; posting then editing with `stream: "edit"` or when Slack refuses `chat.startStream`, and one post with `stream: false`; a DM in a private thread; unaddressed channel messages and reactions only recorded; the approval card in Block Kit; Approve settling the wait and editing the card; a Slack button approving a `pay` wait with no signed link in the shared channel and another person's click refused; a reaction to a reply inside a thread recorded in that thread; the Ask for changes modal declining with its note; a second click told the request was already answered; a click on the card from another channel refused; `<!channel>` and `<!here>` escaped in streamed and final text; a custom widget's button reaching the agent as a message; a redelivered event starting no second run; and 401 for a wrong, stale or missing signature.
- `tests/e2e/sdk-linq.e2e.test.ts` (Postgres): a text starting a run with typing shown and the reply split into bubbles; YES approving a `write`; YES on a `pay` getting the link reply, a forged link refused and the real one approving; STOP blocking every later send, including one from the app's own run, until START, with HELP answered either way; batching quick texts into one run; a photo reaching the model as a file block through a fresh link once the first expires; delivered, read and failed receipts with the send's key; the idempotency key turning an outbox retry into a replay; a bad signature refused with 401, and an unknown sender answered 200 with nothing sent.
- `tests/e2e/sdk-channels.e2e.test.ts` (Postgres, and Temporal for the last case): a failed send retried from the outbox after a restart; `beforeSend` dropping and holding replies while notices still go; a Slack thread kept out of the web handler, with and without `threads: "own"`; the page continuing an SMS thread with the reply staying on the page (`via`); a custom channel with its own opt-out words, STOP on Linq not silencing Slack, and STOP on Slack read as a message; and a Slack approval in a durable run that survives a restart of both the runtime and the worker.

The fake Slack supports `chat.startStream`, `chat.appendStream` and `chat.stopStream` as Slack documents them (a thread and, in a channel, both recipients are required; `chat.update` is refused while a message streams), along with `chat.postMessage`, `chat.update`, `views.open` and modal submissions, button clicks, private file links and people's reactions. The fake Linq checks message parts, records media links, sends and typing, dedupes by idempotency key, answers attachments with Linq's `download_url`, and posts receipts. Linq doesn't document where `override_optout` goes, so the fake reads it beside `message`, where `linq.ts` sends it.

> **Not built yet:** Teams, WhatsApp and email channels, model-authored widgets (decided against), Linq reactions as answers, a durable batching window, and streaming from a durable worker in another process. Slack native streaming has been checked against the fake, which follows Slack's documentation, but not against the live Slack API.
