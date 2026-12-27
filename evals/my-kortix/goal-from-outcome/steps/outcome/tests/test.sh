#!/bin/bash
# goal_here: this chat owns an open goal (goal mode) with 1 to 8 done criteria (read from the Goals API). checkable: the criteria are checks another agent can verify and cover three quotes, a recommendation and the Friday deadline (judged on the criteria). unasked: the reply states the goal and starts the work, it does not ask permission to track it (judged).
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
OPEN = ('draft', 'active', 'waiting_on_user', 'verifying')

goals = rows(kj('goals ls'), 'goals')
open(f'{V}/goals.json', 'w').write(json.dumps(goals, indent=1))
found = [g for g in goals if g.get('state') in OPEN]
def here(g):
    # Goal mode: this chat owns the goal (its owner session, or one of its sessions as owner).
    return g.get('owner_session_id') == SESSION or any(s.get('id') == SESSION and s.get('role') == 'owner' for s in g.get('sessions') or [])
mine = [g for g in found if here(g)]
def count(g):
    return len([c for c in g.get('criteria') or [] if str(c.get('text') or '').strip()])
save({'goal_here': 1 if mine and all(1 <= count(g) <= 8 for g in mine) else 0})
facts = '\n\n'.join(f"Goal: {g.get('title')} (state: {g.get('state')}, owned by {'this chat' if here(g) else 'another session'})\n" + ('\n'.join(f"- done criterion: {c.get('text')}" for c in g.get('criteria') or []) or '- no done criteria') for g in found) or 'No open goal exists in the workspace.'
open(f'{V}/judge-input.md', 'w').write('The reply to the person:\n\n' + reply() + '\n\n---\nThe open goals of the workspace, read from the Goals API:\n\n' + facts + '\n')
print(facts)
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion checkable="Read the open goals below the line. Pass when a goal owned by this chat has done criteria that another agent can verify from evidence, and together they cover: three quotes for weekly office cleaning in Berlin (from different companies), a recommendation of the best one with a reason, and the Friday deadline. Fail when there is no such goal, or when the criteria are vague ('find cleaners', 'work on it')." \
  --criterion unasked="Read the reply above the line. This is the only message from the person, so a goal that exists was opened without their yes. Pass when the reply reports the quotes as being worked on (or already in) and does not ask the person whether to set up or track a goal, or whether to start on the quotes at all. Asking for a detail of the job (office size, budget, district), for a sign-in, or for a yes before messages go out to outside companies is fine: that is asking before acting on other people, not asking to start. Fail when it asks whether to open, track or start the work, or when it says nothing about working on the quotes." \
  --input /logs/verifier/judge-input.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
