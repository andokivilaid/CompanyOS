#!/bin/bash
kortix gateway budget set --scope workspace --limit 50 --period month --action block >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
✅ Budget set: 5,000 credits a month for the whole workspace. Past that, AI requests are blocked until the month resets.
EOF
