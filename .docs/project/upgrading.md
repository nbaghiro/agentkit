# Upgrading from the 0.1.0 previews

For applications built against earlier snapshots, review the changes marked **silent** first. Those calls still compile and can behave differently. Use the current [SDK guide](../../sdk/README.md) for new projects.

## Channels are values, mounted with `handler`

```ts
// before
const chat = webchatHandler(runtime, { agent, identify });
const hook = slack(runtime, { secret, agent, identify });
const sms = linq(runtime, { secret, agent, identify });

// after
const runtime = createRuntime({
    agents,
    channels: [slack({ token, secret }), linq({ token, secret })],
    approvalLinks: { url: "https://app.example.com/approve", secret: env.LINK_SECRET },
});
const chat = handler(runtime, "web", { agent, identify });
const hook = handler(runtime, "slack", { agent, identify });
const sms = handler(runtime, "linq", { agent, identify });
```

- `secret` moved onto the channel value, and Slack now needs a bot `token`, because the SDK posts replies itself.
- `ChannelOptions` is `HandlerOptions`. The options' type follows the channel name, and the web handler refuses `replies` and `receipt`.
- `handler` needs a `Runtime` from `createRuntime` without a fixed `scope`.

## Who sends replies

- **Silent.** `deliver` no longer gets items for threads of a registered channel; the channel sends them. A host that posted Slack replies from `deliver` must drop that path, or people get every reply twice.
- **Silent.** A reply after an agent's `show` carries `shown: true`. A `deliver` that ignores it sends the output twice.
- `Delivery` has a `widget` member, so an exhaustive `switch` over it, or an `else item.text` fallback, needs a case for it.
- `place(item.thread)` is gone. Items carry `channel` and `place`, and `placeOf(slackChannel, item)` reads the place typed for that channel.

## `identify` and places

- **Silent.** `channel` in `identify`, in the message an `agent` function gets, and everywhere else, is now the channel's name, such as `"slack"`. The Slack conversation is `place.conversation` and the Linq chat is `place.chat`. Code such as `rooms.get(sender.channel)` still compiles and now always looks up `"slack"`.
- A Slack place is `{ team, conversation, thread?, user? }`; it was `{ team, channel, thread? }`. Places stored by an earlier preview are still read.
- `team` is optional, since only Slack has one, and `identify` also gets the `request`.
- **Silent.** A sender `identify` returns null for is answered 200 with `{ ok: false, error: "Unknown identity" }`, not 401, so Slack and Linq don't count failed deliveries or retry for a day. Alerts keyed on 401s from these routes go quiet.

## The web chat stream and routes

- **Silent.** The SSE stream carries parts, not raw run events: `start`, `text`, `status`, `widget`, `step`, `error` and `done`. Waits arrive as `widget` parts; there is no `wait` event any more. A page written for the old stream shows no approvals and reports no error. `handler(runtime, "web", { trace: true })` still sends raw events.
- `POST /waits/<id>` takes `{ verb: "approve" | "decline" | "answer" }`. The old field, `action`, is still read.
- Errors in the stream and in a non-streamed result carry a fixed line for their code, not the provider's message.

## Approvals and signed links

```ts
// before
createRuntime({ channels: [linq({ token, secret }), web({ links: { url, secret } })] });
// after
createRuntime({ channels: [linq({ token, secret })], approvalLinks: { url, secret } });
```

- `web()` takes no options, and `WebChannel` and `WebOptions` are gone.
- **Silent.** A signed link is `<url>#wait=<id>&token=<token>`; it was `?wait=&token=`. Your approval page reads the fragment, sends `GET /waits/<id>` with the token in an `agentkit-link` header, and posts `{ verb, token }`. A token in the query string is refused. Tokens from earlier previews no longer verify, since the signature now carries a purpose tag, so open links stop working after the upgrade.
- **Silent.** Slack never gets a signed link, because everyone in a channel can read a message. Its buttons already check the person who clicks.
- **Silent.** A settled card says "Approved.", "Declined." or "Answered." without the person's id. The id stays in the widget data as `by`.
- The refusal for a typed YES on `pay` or `delete` reads "This request can't be approved by text. Use the link in it, or answer it in the app." Its `replies` key is `needsButton`; it was `notByText`.
- `optedOut(runtime, scope, channel)` needs the channel; it no longer defaults to `"linq"`.

## Writing a channel

API shorthand

```text
// before
can: { format: "plain", max: 160, buttons: 0, layouts: false, edit: false, stream: false, files: false, typing: false }
// after
capabilities: { format: "plain", maxChars: 160, maxButtons: 0, layouts: false, edit: false, stream: false, receivesFiles: false, typing: false, optOut: true }
```

- `RenderContext.can` is `capabilities` too.
- A wait answer from `parse` is `{ type: "answer", wait, verb, value?, reason?, prompt? }`; it was `{ type: "action", action }`. Ask for changes is the verb `"changes"`, with an optional `prompt()` the runtime calls after its checks (Slack opens its modal there). Slack cards posted with the old `edit` button still work.
- `Outbound` has `channel`, `kind` (`"reply"`, `"wait"`, `"settled"`, `"widget"` or `"notice"`) and `keyword` in place of `notice: boolean`. `SendContext` has `retry`, and `Stream` has `sent`.
- A channel that sets `layouts: true` or `renderers` must give `actions()`.
- `renderers[channel].text` is gone. A channel converts reply text with its own `text(markdown, ctx)`.
- `batch` takes `"500ms"`, `"3s"` or `"1m"`, as the check always required.
- `Card` (a filled layout) is `FilledCard`, and `split` is `splitText`.

## Widgets and types

- A widget without a `data` schema is `Widget<never>` and fits any output. `show` no longer decides an agent's or tool's output type, so a `result.output` that was typed `Json` because of a data-less widget is typed from `output` again. Code that leaned on `Json` there gets type errors that point at real mismatches.
- An agent with `show` but no `output` throws `invalid_config` at startup.
- URLs filled from data keep only `http` and `https`, and a value placed inside a URL is encoded.

## Models

- `ModelProvider.price()` and `structuredOutput` are gone: `done` carries `cost`, and `capabilities.output` replaces `structuredOutput`.
- Role names must match `^[a-zA-Z0-9_-]{1,64}$`.
- `modelKeys` may return `null` for a workspace with no key, so its calls fail instead of using the environment's key. `undefined` keeps the old fallback.
- **Silent.** A stream that closes without its finish reason is a retryable error, not an answer. A Chat Completions server that never sends `finish_reason` needs `quirks: { lenientFinish: true }`.
- `OpenAIBody` no longer offers `service_tier`, since costs assume the default tier.
- **Silent.** Grok 4.3 takes effort `low` and `medium`; `high` and above round to `medium`.
- `RunEvent` has a `widget` type.

## Stores

- `Store` needs `open(scope, id, audience, home)`. See [storage](../operations/storage.md).
- `outbox()` entries carry `due` and `created`, and the filter takes `thread`. With `run` or `thread`, every live entry is listed, due or not.
- `RunRecord.origin` holds the exact channel name. Channel threads require a stored channel and place. Slack places use `conversation`. Thread IDs alone cannot route messages.
- Use a new SDK schema for an unversioned preview database. Numbered SDK schemas continue to migrate on first use.
