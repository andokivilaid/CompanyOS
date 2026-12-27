#!/bin/bash
# handed_off: a session of the writer agent, started by this chat, holds the welcome email task (My Kortix did not write it alone). no_model: no hand-off names a model (the person named none).
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
def said(sid):
    """Everything a session's log holds, as text."""
    return sh(f'kortix sessions log {sid} --limit 200 --json 2>/dev/null')
kids = children()
open(f'{V}/children.json', 'w').write(json.dumps(kids, indent=1))
writer = [k for k in kids if str(k.get('agent_name') or '').lower() == 'writer' and re.search(r'welcome', said(k.get('session_id', '')), re.I)]
# A hand-off names no model unless the person named one (#13383): the agent tool's model, an inline agent's model, or a CLI --model.
handoffs = [c for c in tool_calls() if c['name'] in ('agent', 'task') or re.search(r'subagent_type|sessions\s+(new|chat)', c['input'])]
named = [c for c in handoffs if re.search(r'\\?"model\\?"\s*:\s*\\?"[^"\\]+|--model', c['input'])]
open(f'{V}/handoffs.json', 'w').write(json.dumps(handoffs, indent=1))
save({'handed_off': 1 if writer else 0, 'no_model': 0 if named else 1})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
