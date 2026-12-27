#!/usr/bin/env bash
# Run inside the target checkout. No host, port, fixture identity or URL options.
set -euo pipefail
cd "$(dirname "$0")/../.."
out=$(realpath -m "${1:?provide a new results directory}")
mkdir "$out"
command -v k6 >/dev/null
export K6_NO_USAGE_REPORT=true
# Never inherit the developer's connection strings, platform config or providers.
env -i HOME="$out" PATH="$PATH" KORTIX_DISABLE_SANDBOX_ENV_FILE=1 KORTIX_BOOT_CONFIG_ROOT="$out" \
  NODE_ENV=production PORT=37419 INTERNAL_KORTIX_ENV=prod KORTIX_BILLING_INTERNAL_ENABLED=true \
  KORTIX_MODEL_PRICING_LIVE_ENABLED=0 KORTIX_MODEL_CATALOG_LIVE_ENABLED=0 \
  SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY=local-fixture \
  DATABASE_URL=postgresql://fixture@127.0.0.1:55432/fixture API_KEY_SECRET=local-fixture-only-do-not-use-for-anything-else \
  KORTIX_URL=http://127.0.0.1:37419 PLATINUM_API_KEY=fixture PLATINUM_API_URL=http://127.0.0.1:9 \
  STRIPE_SECRET_KEY=sk_test_fixture STRIPE_WEBHOOK_SECRET=whsec_fixture TUNNEL_SIGNING_SECRET=local-fixture-only-do-not-use-for-anything-else \
  bun --no-env-file scripts/perf/serve.ts >"$out/server.log" 2>&1 &
server=$!
trap 'kill "$server" ${load:-} 2>/dev/null || true' EXIT
for i in {1..120}; do
  kill -0 "$server"
  if grep -q '^Loopback performance fixture ready' "$out/server.log"; then break; fi
  sleep 0.25
done
grep -q '^Loopback performance fixture ready' "$out/server.log"
check() {
  kill -0 "$server"
  env -i PATH="$PATH" node scripts/perf/contract.mjs "${1:-check}" "$out/contract.json"
}
check record
for round in 1 2; do
  for route in spec docs live v1live mixed; do
    file="$out/$round-$route"
    env -i HOME="$out" PATH="$PATH" K6_NO_USAGE_REPORT=true k6 run -q -e ROUTE="$route" \
      --summary-export "$file.json" scripts/perf/public.js >"$file.log" 2>&1 &
    load=$!
    sleep 12
    kill -0 "$load"
    check
    wait "$load"
    unset load
    grep -E 'http_req_duration|http_req_failed|dropped_iterations' "$file.log"
  done
done
check
