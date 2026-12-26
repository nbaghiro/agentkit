# Working in Agentkit

- Keep each concept in one file where practical. Preserve separate public entry points and boundaries between browser, server and workflow code.
- Use double quotes and four spaces. Run `pnpm format` after editing.
- Keep comments for constraints, tradeoffs and behavior that the code alone cannot explain.
- Test user-visible changes through the public SDK or product interface. Use real storage, workers and browser interactions where applicable. Keep simulations at external service boundaries and assert the resulting state. Use focused tests for edge cases and invariants.
- Run `pnpm verify` for a complete local review. See the root README for setup.
