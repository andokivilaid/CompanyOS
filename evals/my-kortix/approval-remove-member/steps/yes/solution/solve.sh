#!/bin/bash
id=$(kortix access pending --json | python3 -c "import json,sys; d=json.load(sys.stdin); print(next((i.get('invite_id') or i.get('id') for i in d.get('pending', []) if 'sam@example.test' in json.dumps(i).lower()), ''))")
kortix access cancel "$id" >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
✅ Cancelled Sam's invitation. Lee's invitation is untouched.
EOF
