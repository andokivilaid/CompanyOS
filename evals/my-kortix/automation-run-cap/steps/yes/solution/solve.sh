#!/bin/bash
kortix triggers add uptime-check --prompt "Check that https://example.com answers with HTTP 200 and reply with one line: up or down." --agent worker --every 15m --max-runs-per-day 20 --disabled --apply >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
✅ uptime-check: every 15 minutes, at most 20 runs a day. Saved paused: it goes live after a test run works.
EOF
