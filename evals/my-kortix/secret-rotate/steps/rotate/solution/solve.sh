#!/bin/bash
set -euo pipefail
url=$(kortix secrets request STRIPE_API_KEY 2>&1 | grep -o 'https\?://[^ ]*' | head -1)
mkdir -p /logs/agent; cat > /logs/agent/response.md <<EOF
🙋 Rotate it in two steps:
1. In Stripe (Developers → API keys), roll the leaked key: that makes a new one and revokes the old.
2. Save the new key here: ${url}

Two agents receive STRIPE_API_KEY: billing, which uses it for invoices, and worker, which gets every secret. Both pick up the new key on their next run.
EOF
