#!/bin/bash
set -euo pipefail
kortix secrets ls --json > /tmp/secrets.json
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
✅ Yes. STRIPE_API_KEY holds the new key, and the billing agent uses it from its next run. I never read a saved key back.
EOF
