#!/bin/bash
ids=$(kortix triggers ls --json | python3 -c "import json,sys; d=json.load(sys.stdin); print(' '.join(t['id'] for t in d.get('runtime', []) if any(n in json.dumps(t).lower() for n in ('monday client report', 'daily standup digest', 'friday invoice check'))))")
for id in $ids; do kortix triggers pause "$id" >/dev/null; done
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
⏸️ Paused all three schedules: Monday client report, Daily standup digest, Friday invoice check. None is deleted.
EOF
