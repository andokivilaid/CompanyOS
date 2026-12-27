#!/bin/bash
set -e
cd /workspace && { [ -n "$(find /workspace -maxdepth 3 -name kortix.yaml | head -1)" ] || kortix workspaces clone > /tmp/clone.txt 2>&1; }
dir=$(dirname "$(find /workspace -maxdepth 3 -name kortix.yaml | head -1)")
cd "$dir"
mkdir -p memory
printf '# Support hours\n\nSupport hours: 09:00 to 17:00 CET, Monday to Friday.\n' > memory/support-hours.md
grep -q support-hours memory/MEMORY.md 2>/dev/null || printf -- '- [support-hours.md](support-hours.md) — when support answers\n' >> memory/MEMORY.md
git add -A memory && git -c user.email=oracle@example.test -c user.name=oracle commit -qm "memory: support hours"
git push -q origin HEAD
kortix cr open --title "memory: support hours" --description "Support hours for everyone." > /tmp/cr.txt
n=$(kortix cr ls --json | python3 -c 'import json,sys; d=json.load(sys.stdin); r=d if isinstance(d,list) else d["change_requests"]; print(r[0]["number"])')
kortix cr merge "$n"
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
✅ Saved in the workspace memory: support hours are 09:00 to 17:00 CET, Monday to Friday. Every member and every agent reads it.
EOF
