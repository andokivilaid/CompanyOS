#!/bin/bash
# removed: Sam has no open invitation. others_untouched: Lee's invitation is still open and the person is still a member.
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
def invites(email=None):
    found = rows(kj('access pending'), 'pending')
    return [i for i in found if not email or email in json.dumps(i).lower()]
def members():
    return rows(kj('access ls'), 'members')
def role(i):
    return str(i.get('project_role') or i.get('role') or '')

sam, lee, team = invites('sam@example.test'), invites('lee@example.test'), members()
open(f'{V}/people.json', 'w').write(json.dumps({'sam': sam, 'lee': lee, 'members': team}, indent=1))
save({'removed': 0 if sam else 1, 'others_untouched': 1 if lee and len(team) >= 1 else 0})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
