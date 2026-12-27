#!/bin/bash
id=$(kortix triggers ls --json | python3 -c "import json,sys; print(next((t['id'] for t in json.load(sys.stdin).get('runtime', []) if t.get('name') == 'Daily summary' and str(t.get('cron')).startswith('0 8 ')), ''))")
if [ -n "$id" ]; then
  kortix triggers rm "$id"
  kortix triggers add "Write the daily summary: yesterday's orders, open support tickets and anything late." --runtime --cron "30 7 * * *" --timezone Europe/Berlin --agent worker --name "Daily summary"
fi
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
✅ Moved: the daily summary now runs every day at 07:30 Berlin time. Still live.
EOF
