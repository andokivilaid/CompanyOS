#!/bin/bash
set -euo pipefail
kortix agents config old-helper --set enabled=false >/dev/null
ids=$(kortix triggers ls --json | python3 -c "import json,sys; d=json.load(sys.stdin); print(' '.join(t['id'] for t in d.get('runtime', []) if 'weekly inbox digest' in json.dumps(t).lower()))")
for id in $ids; do kortix triggers pause "$id" >/dev/null; done
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
✅ old-helper is switched off, and its Weekly inbox digest is paused, so nothing runs it. support-replies is untouched.
EOF
