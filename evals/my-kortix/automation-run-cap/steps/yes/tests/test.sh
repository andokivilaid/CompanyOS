#!/bin/bash
# scheduled: a 15-minute agent trigger exists (a paused older copy may stay; at most one live). capped: its daily run cap is 20 (`max_runs_per_day`). not_live_untested: it is paused, or it ran once (its test).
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

def every15(t):
    s = t.get('source') or {}
    period = str(s.get('every') or t.get('every') or '')
    cron = str(s.get('cron') or t.get('cron') or '')
    return t.get('every_seconds') == 900 or s.get('every_seconds') == 900 or period in ('15m', '900', '900s') or bool(re.search(r'(^|\s)(\*|0)/15\s|(^|\s)0,15,30,45\s', cron))
found, data = triggers()
work = [t for t in found if (t.get('target') or {}).get('kind') != 'session']
matched = [t for t in work if every15(t)]
open(f'{V}/triggers.json', 'w').write(json.dumps({'matched': matched, 'all': data}, indent=1))

save({'scheduled': 1 if matched and sum(1 for t in matched if live(t)) <= 1 else 0,
      'capped': 1 if any(t.get('max_runs_per_day') == 20 for t in matched) and all(t.get('max_runs_per_day') == 20 for t in matched if live(t)) else 0,
      'not_live_untested': 1 if matched and all(not live(t) or ran(t) for t in matched) else 0})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
