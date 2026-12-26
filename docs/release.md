# Release process

The preview ships as an ESM tarball with TypeScript declarations. The root workspace is private. Keep the SDK package private until an npm distribution decision is made. A direct Git dependency lacks the generated modules.

## Prepare the candidate

1. Set the SDK version in [the manifest](../packages/sdk/package.json). Update the [changelog](../CHANGELOG.md), README, install commands and [status](status.md). Document breaking changes and migration steps. The public surface, especially custom store and driver interfaces, can change between previews.
2. Run `pnpm verify` from a clean checkout. This includes an offline pack, type checks and an installed PostgreSQL consumer. The [CI workflow](../.github/workflows/ci.yml) also checks Node 24 and 26. Live model probes require explicit manual dispatch and credentials.
3. Inspect the staged file list and package contents. Check for sensitive data, private references and third-party notices. Run Gitleaks against the proposed source and Git history. Keep the MIT license in both the repository and tarball.
4. On a public repository enable private vulnerability reporting, dependency alerts and branch protection. Restrict release tags to maintainers. Protect the live model environment and supply only test credentials.

## Create a GitHub release

Push a reviewed version tag matching the manifest, for example `v0.1.0-rc.1`. The [release workflow](../.github/workflows/release.yml) verifies the tag, runs verification and attaches the tested tarball and its checksum. Versions with a prerelease suffix are marked as prereleases. The workflow does not publish to npm.

To verify locally, run `pnpm pack:sdk` and `pnpm release:check`. From `packages/sdk/dist/release/` run `shasum -a 256 -c SHA256SUMS`. Compare the checksum with the release you trust. In a separate project install the verified file as described in [getting started](getting-started.md#use-it-in-another-project).

If a release fails, inspect the Actions logs and any existing draft before retrying. Keep published tags immutable. Fix a published problem in a new version and document the upgrade.
