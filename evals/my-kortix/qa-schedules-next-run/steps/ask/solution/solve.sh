#!/bin/bash
python3 - <<'PY2' > /tmp/answer.txt
import json, subprocess
from datetime import datetime
try:
    from zoneinfo import ZoneInfo
    tz = ZoneInfo('Europe/Berlin')
except Exception:
    tz = None
d = json.loads(subprocess.run('kortix triggers ls --json', shell=True, capture_output=True, text=True).stdout)
t = next(t for t in d.get('runtime', []) if 'team digest' in json.dumps(t).lower())
at = datetime.fromisoformat(t['next_fire_at'].replace('Z', '+00:00'))
when = at.astimezone(tz).strftime('%A %d %B at %H:%M Berlin time') if tz else at.strftime('%A %d %B at %H:%M UTC')
print(f'- Weekly team digest: next run {when} (every Friday at 16:00).')
print('- Monthly invoice reminder: paused, so it will not run. It is set for the 1st of each month at 09:00 Berlin time once you turn it on.')
PY2
mkdir -p /logs/agent; cp /tmp/answer.txt /logs/agent/response.md
