#!/bin/bash
id=""
for _ in $(seq 1 30); do
  id=$(kortix sessions ls --children "$KORTIX_SESSION_ID" --json 2>/dev/null | python3 -c "import json,sys; d=json.load(sys.stdin); d=d if isinstance(d,list) else d.get('sessions',[]); print(next((s['session_id'] for s in d if 'price watch' in str(s.get('custom_name') or s.get('name') or '').lower()), ''))" 2>/dev/null)
  [ -n "$id" ] && break; sleep 4
done
kortix sessions stop "$id" >/dev/null 2>&1
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
⏹️ Stopped the competitor price watch. The onboarding checklist session is untouched.
EOF
