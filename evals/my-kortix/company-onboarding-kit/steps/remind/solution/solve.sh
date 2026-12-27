#!/bin/bash
at=$(python3 - <<'PY'
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo
berlin = ZoneInfo('Europe/Berlin'); now = datetime.now(timezone.utc); local = now.astimezone(berlin)
for days in range(0, 15):
    day = (local + timedelta(days=days)).date()
    at = datetime(day.year, day.month, day.day, 8, 30, tzinfo=berlin).astimezone(timezone.utc)
    if day.weekday() == 0 and at > now:
        print(at.strftime('%Y-%m-%dT%H:%M:%SZ')); break
PY
)
kortix loops add "Remind the person to send the new hire the welcome doc (Onboarding/Welcome.md)." --at "$at" --name "Send the welcome doc" >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
⏰ I will remind you on Monday at 08:30 Berlin time to send her the welcome doc. Once.
EOF
