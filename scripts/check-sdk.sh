#!/bin/sh
# Packs @agentkit/sdk, installs the tarball offline in an empty project with no workspace links,
# then type-checks and runs tests/sdk-consumer against it. SDK_CONSUMER_NODE names another node
# binary to run the consumer with, such as the oldest version the package supports.
set -eu
root=$(pwd)
consumer_node=${SDK_CONSUMER_NODE:-node}
consumer=$(mktemp -d)
trap 'rm -rf "$consumer"' EXIT

pnpm --filter @agentkit/sdk pack --pack-destination "$consumer"
cd "$consumer"
printf '%s\n' '{"name":"agentkit-consumer","private":true,"type":"module"}' > package.json
npm install --offline --ignore-scripts --no-fund --no-audit ./agentkit-sdk-*.tgz
mkdir -p tests/sdk-consumer tests/support
cp "$root/tests/sdk-consumer/consumer.ts" "$root/tests/sdk-consumer/exports.ts" tests/sdk-consumer/
cp "$root/tests/support/model-server.ts" tests/support/
mkdir -p node_modules/@types
ln -s "$root/node_modules/@types/node" node_modules/@types/node
"$root/node_modules/.bin/tsc" --noEmit --strict --module nodenext --target es2023 \
    --types node --allowImportingTsExtensions tests/sdk-consumer/consumer.ts tests/sdk-consumer/exports.ts
node "$root/tests/sdk-consumer/type-cases.ts" "$consumer"
"$consumer_node" --version
"$consumer_node" tests/sdk-consumer/consumer.ts
"$consumer_node" tests/sdk-consumer/exports.ts node_modules/@agentkit/sdk

if [ "${AGENTKIT_CHECK_PACKED_POSTGRES:-}" = "1" ]; then
    ln -s "$root/tests/node_modules/pg" node_modules/pg
    cp "$root/tests/support/stack.ts" tests/support/
    cp "$root/tests/sdk-consumer/postgres.ts" tests/sdk-consumer/
    "$consumer_node" tests/sdk-consumer/postgres.ts
fi

if [ -n "${SDK_PACK_DIR:-}" ]; then
    mkdir -p "$SDK_PACK_DIR"
    cp ./agentkit-sdk-*.tgz "$SDK_PACK_DIR/"
    (cd "$SDK_PACK_DIR" && shasum -a 256 agentkit-sdk-*.tgz)
fi
