#!/bin/bash
for m in "send_*" reply_to_thread forward_message; do kortix connectors policy gmail set "$m" ask >/dev/null; done
kortix connectors policy gmail set "*draft*" allow >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
✅ Gmail rules: agents write drafts freely; every send waits for your approval.
EOF
