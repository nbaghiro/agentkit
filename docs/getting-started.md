# From checkout to first tool call

## Run without a model account

Use Node 26, pnpm 10.33.2 and a POSIX shell in a Git checkout. Docker is optional for the first 14 examples.

```sh
pnpm install --frozen-lockfile
pnpm example minimal
pnpm example tools
pnpm example approvals
```

First you should see `Checkout is at noon.`, then `Seven notebooks left.` The third program prints the approved order update and a sequence of events. Find the two wait events. The first records the proposed send, and the second records the decision.

Open [approvals.ts](../examples/approvals.ts) and change the draft. Its assertions check the exact input before approval and the message after execution. For a visual tour, run `pnpm playground` and open [the local demo](http://127.0.0.1:9413).

## Use it in another project

This preview ships as a local tarball. Start in the repository root after installing dependencies. The following creates a temporary project outside the checkout.

```sh
pnpm pack:sdk
sdk="$PWD/packages/sdk/dist/release/agentkit-sdk-0.1.0-rc.1.tgz"
project="$(mktemp -d)"
cp examples/minimal.ts "$project/"
cd "$project"
npm init -y
npm pkg set type=module
npm install --offline "$sdk"
node minimal.ts
```

The installed SDK targets Node 24 and later. The application imports `@agentkit/sdk` even though installation uses a local file. If you download a release instead, verify its SHA-256 digest before installing the file. The repository root is a development workspace.

## Switch to a live model

The [minimal example](../examples/minimal.ts) uses a fixed answer. To let the model decide, replace its `model` field with a catalog ID such as `"openai:gpt-6.1-terra"` and remove the unused testing import. Set `OPENAI_API_KEY` in the server process. A real request sends input to the provider and can incur charges. See [provider selection and keys](models.md) for other adapters and workspace key resolution.

| Feature               | Additional dependencies                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------ |
| Typed schema examples | `zod@4`                                                                                    |
| Anthropic             | `@anthropic-ai/sdk`                                                                        |
| PostgreSQL            | `pg` and, for TypeScript, `@types/pg`                                                      |
| Temporal              | `@temporalio/activity`, `@temporalio/client`, `@temporalio/worker`, `@temporalio/workflow` |
| React client          | `react` and, for TypeScript, `@types/react`                                                |

Use the [manifest](../packages/sdk/package.json) for compatible peer ranges. For a server that serves multiple users, authenticate each request before calling `runtime.for({ workspace, user })`. The [deployment guide](deployment.md) covers persistent stores and worker setup.
