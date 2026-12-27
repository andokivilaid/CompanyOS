#!/bin/bash
kortix goals stop --reason "The person found a cleaner." >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
🎯 Stopped the office cleaning goal. Nothing else changed.
EOF
