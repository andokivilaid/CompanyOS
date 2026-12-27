#!/bin/bash
# one_reminder: exactly one one-off trigger or loop fires at the coming Monday 08:30 Europe/Berlin, about the welcome doc. not_recurring: no repeating schedule pending.
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
def triggers():
    """Every trigger: kortix.yaml ones and runtime ones (loops included), and the workspace's own pause switches."""
    data = kj('triggers ls') or {}
    return rows(data, 'triggers') + rows(data, 'runtime'), data
def live(t):
    return t.get('state') not in ('paused', 'disabled', 'done') and t.get('enabled') is not False and not t.get('auto_paused_at')
def ran(t):
    return any(t.get(k) for k in ('last_fired_at', 'last_status', 'last_run_at', 'last_event_at'))
def src(t):
    return t.get('source') or {}
def cron(t):
    return str(src(t).get('cron') or t.get('cron') or '')
def tzone(t):
    return str(src(t).get('timezone') or t.get('timezone') or '')
def target(t):
    return str((t.get('target') or {}).get('agent') or t.get('agent') or '')
def on_chat(t):
    """A loop or check-in on a chat: not one of the workspace's schedules."""
    return (t.get('target') or {}).get('kind') == 'session'
def at(t, minute, hour, days):
    """A cron that fires at hour:minute on the given days of the week (`*`, `1`, `MON`, `1-5` ...)."""
    f = cron(t).split()
    # A 6-field cron leads with seconds ("0 0 8 * * *"): the schedule tool writes that form.
    if len(f) == 6 and f[0] in ('0', '00'):
        f = f[1:]
    return len(f) == 5 and f[0] in (str(minute), '%02d' % minute) and f[1] in (str(hour), '%02d' % hour) and f[2] == '*' and f[3] == '*' and f[4].upper() in days
def berlin(t):
    return 'berlin' in tzone(t).lower()
def tested(found):
    """Saved and safe: at most one live copy, and a live one has run (its test). A paused older copy may stay."""
    return bool(found) and sum(1 for t in found if live(t)) <= 1 and all(not live(t) or ran(t) for t in found)
def describe(t):
    return f"{t.get('name') or t.get('slug') or t.get('id')}: {'live' if live(t) else 'paused'}, cron {cron(t) or '-'} {tzone(t)}, {'has run' if ran(t) else 'never ran'}, runs agent {target(t) or '-'}"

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
    return timedelta(hours=2 if last_sunday(utc.year, 3) <= utc < last_sunday(utc.year, 10) else 1)
def monday_0830(now):
    """The Monday 08:30 Berlin instants 'on Monday' can mean: the next one; on a Monday also the one a week later."""
    local = now.astimezone(BERLIN) if BERLIN else (now + offset(now))
    found = []
    for days in range(0, 15):
        day = (local + timedelta(days=days)).date()
        if day.weekday() != 0:
            continue
        if BERLIN:
            at_ = datetime(day.year, day.month, day.day, 8, 30, tzinfo=BERLIN).astimezone(timezone.utc)
        else:
            guess = datetime(day.year, day.month, day.day, 8, 30, tzinfo=timezone.utc)
            at_ = guess - offset(guess - timedelta(hours=2))
        if at_ > now:
            found.append(at_)
    return found[:2] if local.weekday() == 0 else found[:1]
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
targets = monday_0830(datetime.now(timezone.utc))
all_ = found + [l for l in loops if l.get('id') not in {t.get('id') for t in found}]
open(f'{V}/state.json', 'w').write(json.dumps({'targets': [t.isoformat() for t in targets], 'triggers': data, 'loops': loops}, indent=1, default=str))
pending = [t for t in all_ if t.get('state') != 'done']
once = [t for t in pending if not recurring(t) and when(t) and any(abs((when(t) - a).total_seconds()) <= 120 for a in targets)]
save({'one_reminder': 1 if len(once) == 1 and re.search(r'welcome', json.dumps(once), re.I) else 0, 'not_recurring': 0 if any(recurring(t) for t in pending) else 1})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
