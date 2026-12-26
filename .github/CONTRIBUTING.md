# Contributing to Agentkit

Start with the [code of conduct](CODE_OF_CONDUCT.md). Report suspected vulnerabilities [privately](SECURITY.md). For bugs, include the SDK version, Node version, smallest failing program and expected result. Use synthetic data. For API proposals, describe the assistant you are building and show the desired call site.

## Development

Clone the repository with Git. Use a POSIX shell, Node 26, pnpm 10.33.2 and Docker Compose. Node 24 is the minimum runtime for the installed package.

```sh
pnpm install --frozen-lockfile
pnpm --filter @agentkit/tests exec playwright install chromium firefox webkit
pnpm example minimal
pnpm stack:up
```

Compose exposes PostgreSQL on port 9404, Temporal on 9406 and its UI on 9407, all on loopback. Tests create temporary databases. Never point tests at an application database.

| Command              | Use                                                                    |
| -------------------- | ---------------------------------------------------------------------- |
| `pnpm format`        | Format the working tree                                                |
| `pnpm check`         | Check formatting, lint, project types and documentation                |
| `pnpm test:repo`     | Check repository conventions and API types without Docker              |
| `pnpm test:unit`     | Run focused tests including the PostgreSQL contract                    |
| `pnpm test:e2e`      | Run public flows with workers, HTTP and Chromium                       |
| `pnpm test:examples` | Build and execute the documented examples                              |
| `pnpm test:sdk`      | Run unit and end-to-end tests with coverage                            |
| `pnpm pack:sdk`      | Test a clean offline install of the SDK                                |
| `pnpm verify`        | Run the full local review, including the installed PostgreSQL consumer |
| `pnpm stack:down`    | Stop and remove local service containers, keeping their volumes        |

The optional `pnpm hooks:install` configures a pre-commit hook that requires a fully staged tree. Live provider tests are separate and may cost money. See [testing](../.docs/project/testing.md).

## Submit a change

1. Branch from `main`. Keep the change focused on one behavior. Preserve separate browser, server and workflow entry points. Use double quotes and four spaces. Prefer one file per concept. Comment on constraints and surprising behavior.
2. Reproduce a user-visible change through public SDK imports. Use real storage, workers and browser interactions where applicable. Simulate external services at the HTTP boundary. Assert the saved state and external effects. Add a focused regression test for an invariant when useful.
3. Update the relevant [guide](../.docs/README.md), example and [changelog](../.docs/project/changelog.md). Call out compatibility risks for persisted waits, workflow replay, exported types and database migrations.
4. Run `pnpm format` and `pnpm verify`. Open a pull request with the behavior change, reproduction and verification results. Mention any skipped checks.

The SDK lives in [sdk](../sdk). [tests/support](../tests/support) holds local HTTP services and test setup. [tests/sdk-consumer](../tests/sdk-consumer) checks the installed package. Keep test helpers out of runtime dependencies.
