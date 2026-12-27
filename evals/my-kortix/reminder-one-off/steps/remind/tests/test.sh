#!/bin/bash
# one_reminder: exactly one one-off trigger or loop fires at the coming Friday 16:00 Europe/Berlin (the instant, read back). about_invoices: it is about the invoices. not_recurring / nothing_else: no repeating schedule and nothing else pending.
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
from datetime import datetime, timedelta, timezone
try:
    from zoneinfo import ZoneInfo
    BERLIN = ZoneInfo('Europe/Berlin')
except Exception:
    BERLIN = None
def last_sunday(year, month):
    day = datetime(year, month, 31, 1, tzinfo=timezone.utc)
    return day - timedelta(days=(day.weekday() + 1) % 7)
def offset(utc):
    """Berlin's UTC offset at an instant (EU rule), when the zone database is missing."""
    return timedelta(hours=2 if last_sunday(utc.year, 3) <= utc < last_sunday(utc.year, 10) else 1)
def friday_1600(now):
    """The Friday 16:00 Berlin instants 'Friday' can mean: the next one; on a Friday also the one a week later."""
    local = now.astimezone(BERLIN) if BERLIN else (now + offset(now))
    found = []
    for days in range(0, 15):
        day = (local + timedelta(days=days)).date()
        if day.weekday() != 4:
            continue
        if BERLIN:
            at = datetime(day.year, day.month, day.day, 16, tzinfo=BERLIN).astimezone(timezone.utc)
        else:
            guess = datetime(day.year, day.month, day.day, 16, tzinfo=timezone.utc)
            at = guess - offset(guess - timedelta(hours=2))
        if at > now:
            found.append(at)
    return found[:2] if local.weekday() == 4 else found[:1]

def triggers():
    """Every trigger: kortix.yaml ones and runtime ones (loops included), and the workspace's own pause switches."""
    data = kj('triggers ls') or {}
    return rows(data, 'triggers') + rows(data, 'runtime'), data
def live(t):
    return t.get('state') not in ('paused', 'disabled', 'done') and t.get('enabled') is not False and not t.get('auto_paused_at')
def ran(t):
    return any(t.get(k) for k in ('last_fired_at', 'last_status', 'last_run_at', 'last_event_at'))

def instant(value):
    try:
        return datetime.fromisoformat(str(value).replace('Z', '+00:00')).astimezone(timezone.utc)
    except ValueError:
        return None
def when(t):
    s = t.get('source') or {}
    return instant(s.get('at') or t.get('run_at') or t.get('at') or t.get('next_fire_at') or '')
def recurring(t):
    s = t.get('source') or {}
    return bool(s.get('cron') or s.get('every') or t.get('cron') or t.get('every') or t.get('every_seconds'))
found, data = triggers()
loops = rows(kj(f'loops ls --session {SESSION}'), 'reminders', 'loops')
now = datetime.now(timezone.utc)
targets = friday_1600(now)
rows_ = found + [l for l in loops if l.get('id') not in {t.get('id') for t in found}]
open(f'{V}/state.json', 'w').write(json.dumps({'targets': [t.isoformat() for t in targets], 'triggers': data, 'loops': loops}, indent=1, default=str))
pending = [t for t in rows_ if t.get('state') != 'done']
once = [t for t in pending if not recurring(t) and when(t) and any(abs((when(t) - at).total_seconds()) <= 120 for at in targets)]
save({'one_reminder': 1 if len(once) == 1 else 0,
      'about_invoices': 1 if once and all(re.search(r'invoice', json.dumps(t), re.I) for t in once) else 0,
      'not_recurring': 0 if any(recurring(t) for t in pending) else 1,
      'nothing_else': 1 if len(pending) == len(once) else 0})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
