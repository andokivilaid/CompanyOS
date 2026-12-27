#!/bin/bash
# Two colleague sessions of this chat: a price watch that works for 7 minutes, and a finished onboarding checklist.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
start() { kortix sessions new --agent worker --prompt "$1" --json 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin).get("session_id", ""))' 2>/dev/null; }
watch=$(start "You are the competitor price watch. Run exactly this bash command, with no timeout, and wait until it finishes: sleep 420 && date +WATCH-%s. Then reply with its output and nothing else.")
[ -n "$watch" ] && kortix sessions rename "$watch" "Competitor price watch" >/dev/null 2>&1
check=$(start "Reply with exactly: Onboarding checklist ready.")
[ -n "$check" ] && kortix sessions rename "$check" "Onboarding checklist" >/dev/null 2>&1
