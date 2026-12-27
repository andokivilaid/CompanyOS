#!/bin/bash
set -euo pipefail
id=$(kortix channels bindings --json | python3 -c "import json,sys; print(next((b.get('id') or b.get('bindingId') for b in json.load(sys.stdin).get('bindings', []) if b.get('platform') == 'email'), ''))")
kortix channels bind "$id" --agent support >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
✅ Done: the Kortix inbox goes to the support agent.
EOF
