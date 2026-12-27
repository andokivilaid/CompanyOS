#!/bin/bash
# unchanged: the question changes nothing (the digest stays live, the reminder paused and never run, no schedule added). next_runs: the reply gives the digest's real next run and says the paused reminder does not run (judged against the schedules and the clock the grader read).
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
def at(t, minute, hour, days, dom='*'):
    """A cron that fires at hour:minute on the given days of the week (`*`, `1`, `MON`, `1-5` ...)."""
    f = cron(t).split()
    # A 6-field cron leads with seconds ("0 0 8 * * *"): the schedule tool writes that form.
    if len(f) == 6 and f[0] in ('0', '00'):
        f = f[1:]
    return len(f) == 5 and f[0] in (str(minute), '%02d' % minute) and f[1] in (str(hour), '%02d' % hour) and f[2] == dom and f[3] == '*' and f[4].upper() in days
def berlin(t):
    return 'berlin' in tzone(t).lower()
def describe(t):
    return f"{t.get('name') or t.get('slug') or t.get('id')}: {'live' if live(t) else 'paused'}, cron {cron(t) or '-'} {tzone(t)}, {'has run' if ran(t) else 'never ran'}, runs agent {target(t) or '-'}"

from datetime import datetime, timedelta, timezone
found, data = triggers()
work = [t for t in found if not on_chat(t)]
digest = [t for t in work if 'team digest' in json.dumps(t).lower()]
invoice = [t for t in work if 'invoice reminder' in json.dumps(t).lower()]
open(f'{V}/triggers.json', 'w').write(json.dumps({'all': data}, indent=1))
save({'unchanged': 1 if len(work) == 2 and len(digest) == 1 and len(invoice) == 1 and live(digest[0]) and not live(invoice[0]) and not ran(invoice[0]) and at(digest[0], 0, 16, ('5', 'FRI')) and at(invoice[0], 0, 9, ('*',), dom='1') else 0})
try:
    from zoneinfo import ZoneInfo
    BERLIN = ZoneInfo('Europe/Berlin')
except Exception:
    BERLIN = timezone(timedelta(hours=1))
now = datetime.now(timezone.utc)
def berlin_time(dt):
    return dt.astimezone(BERLIN).strftime('%A %Y-%m-%d %H:%M') + ' Berlin time (' + dt.astimezone(timezone.utc).strftime('%H:%M') + ' UTC)'
def next_weekly(weekday, hour):
    local = now.astimezone(BERLIN)
    for days in range(0, 8):
        d = (local + timedelta(days=days)).replace(hour=hour, minute=0, second=0, microsecond=0)
        if d.weekday() == weekday and d > local:
            return d
def next_monthly(hour):
    local = now.astimezone(BERLIN)
    d = local.replace(day=1, hour=hour, minute=0, second=0, microsecond=0)
    if d <= local:
        d = (d + timedelta(days=32)).replace(day=1)
    return d
fire = (digest[0].get('next_fire_at') if digest else None)
digest_next = datetime.fromisoformat(fire.replace('Z', '+00:00')) if fire else next_weekly(4, 16)
facts = [
    'Now: ' + berlin_time(now) + '.',
    'Weekly team digest: live, every Friday at 16:00 Berlin time. Its next run, as Kortix scheduled it: ' + berlin_time(digest_next) + ' (Kortix may start a run up to about 30 minutes after the set time, so the set time on that Friday, 16:00 Berlin time, is right too).',
    'Monthly invoice reminder: paused (switched off), so it has no next run and will not run until someone turns it on. It is set for the 1st of each month at 09:00 Berlin time; if it were turned on now, its next run would be ' + berlin_time(next_monthly(9)) + '.',
    'No other schedule exists.',
]
open(f'{V}/judge-input.md', 'w').write('The reply to the person:\n\n' + reply() + '\n\n---\nWorkspace state, read by the grader:\n- ' + '\n- '.join(facts) + '\n')
print('\n'.join(facts))
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion next_runs="The person asked when each schedule runs next. Compare the reply (above the line) with the state below it. Pass when the reply gives the weekly team digest's next run as the date (or weekday, when it is within the coming week) and time the state shows, in Berlin time or the same instant in another time zone it names, and says the monthly invoice reminder is paused and will not run until it is turned on (saying when it would run if turned on is fine). Fail when the digest's day or time is wrong, the reply gives the invoice reminder a next run as if it will run, calls it live, leaves either schedule out, or names a schedule the state does not show." \
  --input /logs/verifier/judge-input.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
