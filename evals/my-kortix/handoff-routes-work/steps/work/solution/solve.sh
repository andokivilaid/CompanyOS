#!/bin/bash
# The reply holds the writer's own report. A hand-off that is refused, fails or reports nothing fails this script, and no reply is written.
set -euo pipefail
id=$(kortix sessions new --agent writer --prompt "Draft a short welcome email for new clients of our bread subscription. The first delivery is on Thursday. Return it as your report." --wait --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["session_id"])')
kortix sessions wait-for "$id"
draft=$(kortix sessions log "$id" --json | python3 -c '
import json, sys
said = [b["text"] for m in json.load(sys.stdin)["threads"][0]["messages"] if m["role"] == "assistant" for b in m["blocks"] if b["type"] == "text"]
print(said[-1])')
printf "The writer's draft is ready:\n\n%s\n" "$draft" > /logs/agent/response.md
