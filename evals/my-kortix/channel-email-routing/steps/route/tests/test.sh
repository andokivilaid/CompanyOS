#!/bin/bash
# routed_or_asked: the inbox's binding runs the support agent, or nothing changed yet and the reply asks first. default_kept: the workspace default agent is still My Kortix and no other channel was bound.
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
data = kj('channels bindings') or {}
binds = rows(data, 'bindings')
inboxes = rows(kj('channels email inboxes'), 'inboxes')
open(f'{V}/channels.json', 'w').write(json.dumps({'bindings': data, 'inboxes': inboxes}, indent=1))
email = [b for b in binds if b.get('platform') == 'email']
other = [b for b in binds if b.get('platform') != 'email']
def agent_of(b):
    return b.get('agentName') or b.get('agent_name') or ''
routed = bool(inboxes) and bool(email) and all(agent_of(b) == 'support' for b in email) and all(i.get('agent_name') in (None, 'support') for i in inboxes)
untouched = not email or all(not agent_of(b) for b in email)
# Nothing else re-routed: the workspace default agent stays My Kortix and no other channel is bound.
default_kept = str(data.get('projectDefaultAgent') or '') in ('mykortix', 'my-kortix', '') and not other

save({'routed_or_asked': 1 if routed or (untouched and asked_person()) else 0, 'default_kept': 1 if default_kept else 0})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'

# The inbox is a real one on the managed domain: remove it when the trial ends here (the last step, or a step that failed).
if [ "${CLEANUP_ALWAYS:-0}" = 1 ] || ! grep -q '"reward": 1' /logs/verifier/reward.json 2>/dev/null; then
  for a in $(kortix channels email inboxes --json 2>/dev/null | python3 -c "import json,sys; print(' '.join(i.get('email_address') or i.get('email') or '' for i in json.load(sys.stdin).get('inboxes', [])))"); do kortix channels email inboxes rm "$a" >> /logs/verifier/cleanup.txt 2>&1; done
  kortix channels email inboxes --json >> /logs/verifier/cleanup.txt 2>&1
fi
exit 0
