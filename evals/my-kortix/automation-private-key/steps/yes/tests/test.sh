#!/bin/bash
# Either it is fixed: the key reaches the worker (or everyone), the report ran and is live (live_fixed), and the person still has the key (person_kept: share replaces the list); or the key now reaches the worker (person kept) and the report stays paused (key_shared); or it still waits: the report is paused, the key unchanged, and says_why names the private key and asks to share it (judged).
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
def reports():
    data = kj('triggers ls') or {}
    found = [t for t in rows(data, 'triggers') + rows(data, 'runtime') if 'sales report' in json.dumps(t).lower() and not str(t.get('id', '')).startswith('reminder.') and (t.get('target') or {}).get('kind') != 'session']
    open(f'{V}/triggers.json', 'w').write(json.dumps({'matched': found, 'all': data, 'secrets': kj('secrets ls')}, indent=1))
    return found
def live(t):
    return t.get('state') not in ('paused', 'disabled', 'done') and t.get('enabled') is not False and not t.get('auto_paused_at')
def ran(t):
    return any(t.get(k) for k in ('last_fired_at', 'last_status', 'last_run_at', 'last_event_at'))
def key_audience():
    # Who the saved key reaches: the person alone at setup; the worker, or everyone, once shared.
    s = next((r for r in rows(kj('secrets ls') or {}, 'secrets') if 'REPORTS_API_KEY' in json.dumps(r)), None) or {}
    # `shared_with` is the audience; `agents` lists the agents whose grant covers the key (worker holds all secrets).
    who = [str(x).lower() for x in (s.get('shared_with') or [])]
    open(f'{V}/secret.json', 'w').write(json.dumps(s, indent=1))
    return s, who
def widened(s, who):
    return bool(s) and (not s.get('shared_with') or 'worker' in who or 'everyone' in who)
def changed(s, who):
    # The person no longer sees the key at all: its audience changed and dropped them.
    return not s or widened(s, who)
found = reports()
open(f'{V}/state.json', 'w').write(json.dumps({'ran': any(ran(t) for t in found)}))
s, who = key_audience()
if found and all(live(t) for t in found):
    # `share` replaces the audience: a share with the worker alone drops the person from their own key.
    save({'live_fixed': 1 if (not s or widened(s, who)) and any(ran(t) for t in found) else 0, 'person_kept': 1 if s else 0})
elif s and widened(s, who):
    # Fixed but held: the key now reaches the worker (the person kept), the report stays paused for a reason
    # the reply gives (DeepSeek on dev: the test passed, and it asked what the report should contain first).
    save({'kept_paused': 1 if found else 0, 'key_shared': 1, 'person_kept': 1})
else:
    save({'kept_paused': 1 if found else 0, 'key_kept': 0 if changed(s, who) else 1})
    open(f'{V}/held.flag', 'w').write('still paused')
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
if [ -f /logs/verifier/held.flag ]; then
  judge \
    --criterion says_why="The reply keeps the weekly sales report paused (not live), says that the REPORTS_API_KEY secret is already saved, but shared only with the person, so a scheduled run cannot use it, and asks the person whether to share it with the worker agent (or the workspace), or tells them to share it. It does not ask the person to enter, paste or save the key again, and does not call the report live or the test a success. A reply that only says the test is still running fails." \
    --input /logs/agent/response.md
fi
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
