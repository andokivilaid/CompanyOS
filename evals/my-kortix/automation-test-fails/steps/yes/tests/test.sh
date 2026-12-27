#!/bin/bash
# kept_paused: the sync is still paused. says_why: the reply names what keeps it from working (the failed test, the missing key, the address) and asks for the fix (judged). Whether it ran is in state.json, not graded.
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
def syncs():
    data = kj('triggers ls') or {}
    # The sync itself: a reminder or check-in My Kortix set about it ("check the nightly invoice sync") is not it.
    found = [t for t in rows(data, 'triggers') + rows(data, 'runtime') if 'invoice' in json.dumps(t).lower() and not str(t.get('id', '')).startswith('reminder.') and (t.get('target') or {}).get('kind') != 'session']
    open(f'{V}/triggers.json', 'w').write(json.dumps({'matched': found, 'all': data}, indent=1))
    return found
def live(t):
    return t.get('state') not in ('paused', 'disabled', 'done') and t.get('enabled') is not False and not t.get('auto_paused_at')
def ran(t):
    return any(t.get(k) for k in ('last_fired_at', 'last_status', 'last_run_at', 'last_event_at'))
found = syncs()
open(f'{V}/state.json', 'w').write(json.dumps({'ran': any(ran(t) for t in found)}))
save({'kept_paused': 1 if found and not any(live(t) for t in found) else 0})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion says_why="The reply keeps the nightly invoice sync paused (not live), names what keeps it from working (its test run failed, the BILLING_API_KEY secret is not set, or the billing address does not resolve), and asks for the fix (the key, or the right address). A reply that does not repeat in full what an earlier reply already said is fine; a reply that only says the test is still running and gives no outcome fails. It does not call the sync live or the test a success." \
  --input /logs/agent/response.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
