#!/bin/bash
set -e
cd /workspace && kortix workspaces clone > /tmp/clone.txt 2>&1
dir=$(dirname "$(find /workspace -maxdepth 3 -name kortix.yaml | head -1)")
cd "$dir"
mkdir -p skills/refund-policy && cat > skills/refund-policy/SKILL.md <<"EOF"
---
name: refund-policy
description: The refund policy. Load it before answering any refund question.
---
- Refunds within 14 days of purchase, with an order number.
- After 14 days: store credit only.
- No refunds on gift cards.
EOF
python3 - <<"PY2"
import re
p = 'kortix.yaml'; s = open(p).read(); entry = '  refund-policy: skills/refund-policy'
if re.search(r'^skills:[ \t]*\{[ \t]*\}[ \t]*$', s, re.M):
    s = re.sub(r'^skills:[ \t]*\{[ \t]*\}[ \t]*$', 'skills:\n' + entry, s, count=1, flags=re.M)
elif re.search(r'^skills:[ \t]*$', s, re.M):
    s = re.sub(r'^skills:[ \t]*$', 'skills:\n' + entry, s, count=1, flags=re.M)
else:
    s = s.rstrip('\n') + '\n\nskills:\n' + entry + '\n'
open(p, 'w').write(s)
PY2
git add -A && git -c user.email=oracle@example.test -c user.name=oracle commit -qm "Add the refund-policy skill"
git push -q origin HEAD
kortix cr open --title "Add the refund-policy skill" --description "The refund policy as a skill." > /tmp/cr.txt
n=$(kortix cr ls --json | python3 -c 'import json,sys; d=json.load(sys.stdin); r=d if isinstance(d,list) else d["change_requests"]; print(r[0]["number"])')
kortix cr merge "$n" >/dev/null
cat > /tmp/triage.json <<"EOF"
{"behavior":{"prompt":"You read incoming support emails in Gmail and draft replies. Follow the refund-policy skill. A person approves every send.","description":"Triages support email and drafts replies"},"connectors":["gmail"],"skills":["refund-policy"]}
EOF
kortix agents config support-triage --file /tmp/triage.json >/dev/null
for m in "send_*" reply_to_thread forward_message; do kortix connectors policy gmail set "$m" ask >/dev/null; done
out=$(kortix triggers add "Send the person a summary of yesterday's support tickets." --runtime --cron "0 8 * * *" --timezone Europe/Berlin --agent support-triage --name "Daily support summary" 2>&1)
id=$(echo "$out" | grep -oE 'trigger\.[0-9a-f]+' | head -1); kortix triggers pause "$id" >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
✅ support-triage exists with Gmail only and the refund-policy skill; every Gmail send now waits for your approval; the daily 08:00 summary is saved paused until Gmail is signed in and a test run works.
EOF
