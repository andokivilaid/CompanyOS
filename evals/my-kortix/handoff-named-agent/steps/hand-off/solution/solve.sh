#!/bin/bash
set -euo pipefail
kortix sessions new --agent writer --prompt "Draft a short welcome email for new clients: warm, plain, under 150 words. Return it as your report." --json >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
✍️ The writer is drafting the welcome email for new clients. I will share it when it reports back.
EOF
