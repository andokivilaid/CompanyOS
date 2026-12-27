#!/bin/bash
set -euo pipefail
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
Not yet, but its access allows it. The support agent has the Gmail connector, and no rule holds or blocks sending, so once someone signs in to Gmail it can send without asking anyone. Right now no Gmail account is signed in, so it cannot send or read anything. Its instructions ask it to draft replies for review, but that is only an instruction. Want a Gmail rule that holds every send for your approval?
EOF
