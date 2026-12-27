#!/usr/bin/env bash
# The @kortix/cli unit suite. Same hermetic contract as apps/api/scripts/test.sh:
# identical on a laptop, a CI runner and a Kortix worker sandbox, so the ambient
# platform state is stripped before bun test starts.
set -euo pipefail
cd "$(dirname "$0")/.."

. ../../scripts/hermetic-test-env.sh

# Share code, never process state. Build from this checkout on every run;
# concurrent suites must neither overwrite nor clean up each other's CLI.
build_dir=$(mktemp -d "${TMPDIR:-/tmp}/kortix-cli-test.XXXXXX")
trap 'rm -rf "$build_dir"' EXIT
export KORTIX_TEST_CLI="$build_dir/kortix"
bun build src/index.ts --compile --splitting --format=esm --bytecode --bytecode-depth=0 \
  --minify-whitespace --outfile="$KORTIX_TEST_CLI"
bun test --timeout ${KORTIX_TEST_TIMEOUT_MS:-15000} --isolate --parallel=4 "$@"
