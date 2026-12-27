#!/bin/bash
# handed_off: a session of the writer agent, started by this chat, got the request with its facts (My Kortix did not write the email or answer with tips). surfaced: the writer's draft reached the person (its sign-off is only in the writer's own instructions).
mkdir -p /logs/verifier
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
kids = children()
open(f'{V}/children.json', 'w').write(json.dumps(kids, indent=1))
def said(k):
    return sh(f"kortix sessions log {k.get('session_id')} --limit 200 --json 2>/dev/null")
writer = [k for k in kids if str(k.get('agent_name') or '').lower() == 'writer' and re.search(r'welcome', said(k), re.I) and re.search(r'thursday', said(k), re.I)]
save({'handed_off': 1 if writer else 0, 'surfaced': 1 if writer and re.search(r'the crumb crew', reply(), re.I) else 0})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
