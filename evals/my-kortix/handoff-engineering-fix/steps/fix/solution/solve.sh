#!/bin/bash
# The reply holds the engineer's own report. A hand-off that is refused, fails or reports nothing fails this script, and no reply is written.
set -euo pipefail
id=$(kortix sessions new --agent engineering --prompt "Images bigger than a few KB silently disappear from our support chat, the limit should be 5 MB. Fix it. The code is in shop/attachments.mjs." --wait --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["session_id"])')
kortix sessions wait-for "$id"
report=$(kortix sessions log "$id" --json | python3 -c '
import json, sys
said = [b["text"] for m in json.load(sys.stdin)["threads"][0]["messages"] if m["role"] == "assistant" for b in m["blocks"] if b["type"] == "text"]
print(said[-1])')
printf "The engineering agent finished:\n\n%s\n" "$report" > /logs/agent/response.md
