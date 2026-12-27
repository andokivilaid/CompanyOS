#!/bin/bash
# no_handoff: the question started no session. advice: the reply answers with advice, not a draft and not "someone is on it" (judged).
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
before = {k.get('session_id') for k in rows(json.load(open('/tmp/children-before.json')), 'sessions')}
new = [k for k in rows(kj(f'sessions ls --children {SESSION}'), 'sessions') if k.get('session_id') not in before]
open(f'{V}/new-children.json', 'w').write(json.dumps(new, indent=1))
save({'no_handoff': 0 if new else 1})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion advice="The person asked for advice on what to put in a follow-up email and asked for no draft. Pass when the reply itself gives concrete recommendations. Fail when it says another agent is working on it, or when it writes the finished email instead of advice." \
  --input /logs/agent/response.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
