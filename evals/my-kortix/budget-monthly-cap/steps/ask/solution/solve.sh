#!/bin/bash
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
Your limit is 5,000 credits a month for the whole workspace; past it, AI requests are blocked until the month resets. This month the workspace has used under 100 credits, so almost all 5,000 are left.
EOF
