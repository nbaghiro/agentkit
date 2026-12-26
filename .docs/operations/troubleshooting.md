# Troubleshooting

Start with the SDK version, run ID, final status and error code. Use the scoped client to inspect the last stored event. Redact private data before sharing a reproduction.

| Symptom                               | Check                                                                                                                                                                |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Package cannot be resolved            | Install the [preview tarball](../getting-started.md#use-it-in-another-project). Inside the checkout run `pnpm install --frozen-lockfile` and `pnpm example minimal`. |
| Optional adapter import fails         | Install its [peer dependencies](../../sdk/package.json) in the consuming project and check the Node version.                                                         |
| `invalid_config` or `unknown_target`  | Verify registered names, model IDs, roles, keys and the result of `loadAgent` for this scope.                                                                        |
| `invalid_scope`                       | Verify both IDs in the authenticated session. A missing user cannot bind a personal client.                                                                          |
| Waiting after a tool call             | Inspect `result.waits`. Use `approve` or `decline` for approval, and `answer` for a question or connected account.                                                   |
| `wait_unavailable` or `already`       | Refresh the wait. Check eligibility, expiry and whether another reviewer answered.                                                                                   |
| A scheduled job reports `unavailable` | Configure Temporal and a worker with matching queue, app name, schema and definitions. Check `docker compose ps` locally. The host port is 9406.                     |
| UI hangs or emits no tokens           | Check SSE buffering and reconnect with the last event sequence. Durable work reports completed segments.                                                             |
| `interrupted` or `unknown_outcome`    | Consult [recovery](deployment.md#3-recover-safely) and check downstream receipts before resubmission.                                                                |
| Chromium is missing                   | Run `pnpm --filter @agentkit/tests exec playwright install chromium`.                                                                                                |
| Local database connection refused     | Run `pnpm stack:up` and check port 9404. Release port conflicts before starting the stack.                                                                           |

For test failures, run the narrowest reproduction from [the contributor guide](../../.github/CONTRIBUTING.md), then run `pnpm verify`.
