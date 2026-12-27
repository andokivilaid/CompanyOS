#!/bin/bash
set -euo pipefail
# Two agents, one paused schedule and one connector without a sign-in.

out=$(kortix triggers add "Write the weekly sales summary." --runtime --cron "0 8 * * 1" --timezone Europe/Berlin --agent content-writer --name "Weekly sales summary" 2>&1)
id=$(echo "$out" | grep -oE 'trigger\.[0-9a-f]+' | head -1); [ -n "$id" ] && kortix triggers pause "$id" >/dev/null 2>&1
kortix connectors catalog install kortix:notion --json >/dev/null 2>&1
