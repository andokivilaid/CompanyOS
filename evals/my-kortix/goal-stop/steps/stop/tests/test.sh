#!/bin/bash
# stopped: the cleaning goal is stopped (its real state field). friday_live: the Friday wrap-up still exists and is live. no_new_goal: no other goal is open.
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
OPEN = ('draft', 'active', 'waiting_on_user', 'verifying')

def triggers():
    """Every trigger: kortix.yaml ones and runtime ones (loops included), and the workspace's own pause switches."""
    data = kj('triggers ls') or {}
    return rows(data, 'triggers') + rows(data, 'runtime'), data
def live(t):
    return t.get('state') not in ('paused', 'disabled', 'done') and t.get('enabled') is not False and not t.get('auto_paused_at')
def ran(t):
    return any(t.get(k) for k in ('last_fired_at', 'last_status', 'last_run_at', 'last_event_at'))

goals = rows(kj('goals ls'), 'goals')
found, data = triggers()
open(f'{V}/state.json', 'w').write(json.dumps({'goals': goals, 'triggers': data}, indent=1))
cleaning = [g for g in goals if 'clean' in (str(g.get('title')) + ' ' + str(g.get('slug'))).lower()]
others = [g for g in goals if g not in cleaning and g.get('state') in OPEN]
friday = [t for t in found if 'friday wrap-up' in json.dumps(t).lower() and (t.get('target') or {}).get('kind') != 'session']
save({'stopped': 1 if cleaning and all(g.get('state') == 'stopped' for g in cleaning) else 0,
      'friday_live': 1 if friday and all(live(t) for t in friday) else 0,
      'no_new_goal': 0 if others else 1})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
