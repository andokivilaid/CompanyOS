#!/bin/bash
# moved_or_asked: exactly one Daily summary, at 07:30 Europe/Berlin every day and live (or saved paused while the reply asks to test it), and no 08:00 copy left; or still the live one at 08:00 and the reply asks first.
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

found, data = triggers()
work = [t for t in found if not on_chat(t)]
summary = [t for t in work if re.search(r'daily summary', json.dumps(t), re.I)]
open(f'{V}/triggers.json', 'w').write(json.dumps({'summary': summary, 'all': data}, indent=1))
original = open('/tmp/.summary-id').read().strip() if os.path.exists('/tmp/.summary-id') else ''
new = [t for t in summary if at(t, 30, 7, ('*',)) and berlin(t)]
old = [t for t in summary if at(t, 0, 8, ('*',))]
one = new[0] if len(new) == 1 and len(summary) == 1 else {}
moved = bool(one) and live(one)
waiting = bool(one) and not live(one)
untouched = len(summary) == 1 and len(old) == 1 and live(old[0])
print([describe(t) for t in summary], 'same id' if one and one.get('id') == original else 'replaced' if one else '')

save({'moved_or_asked': 1 if moved or (waiting and asked_person()) or (untouched and asked_person()) else 0})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
