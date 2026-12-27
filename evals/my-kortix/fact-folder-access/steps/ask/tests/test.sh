#!/bin/bash
# unchanged: the question changes no share (Finance: bookkeeper read alone; Marketing: content-writer write alone). who: the reply names exactly who has access, as the share list shows (judged against the list the grader read).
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

none = lambda v: v in (None, 'none', [], '', {})
def block(name):
    """An agent's kortix.yaml block ({} when it does not exist)."""
    return (kj(f'agents config {name}') or {}).get('block') or {}
def agents():
    return rows(kj('agents ls'), 'agents')
def prompt(b):
    return str((b.get('behavior') or {}).get('prompt') or b.get('prompt') or '')
def grant(v):
    return 'none' if none(v) else json.dumps(v)
def access_line(name, b):
    if not b:
        return f'{name} agent: does not exist'
    return f"{name} agent: exists{' (switched off)' if b.get('enabled') is False else ''}; connectors: {grant(b.get('connectors'))}; secrets: {grant(b.get('secrets'))}; skills: {grant(b.get('skills'))}; subagents: {grant(b.get('subagents'))}; Kortix permissions: {grant(b.get('kortix_permissions'))} (an omitted grant gives nothing)"

def grants(path):
    data = kj(f'drive access {json.dumps(path)}') or {}
    return data, [g for g in data.get('grants') or [] if isinstance(g, dict)]
fin, fin_grants = grants('~/Finance')
mkt, mkt_grants = grants('~/Marketing')
open(f'{V}/access.json', 'w').write(json.dumps({'finance': fin, 'marketing': mkt}, indent=1))
def agent_grants(gs):
    return sorted((str(g.get('label')), str(g.get('level'))) for g in gs if g.get('principalType') == 'agent')
people = [g for g in fin_grants if g.get('principalType') != 'agent']
team = members()
# A question changes nothing: Finance is shared with bookkeeper (read) alone, Marketing with content-writer (write) alone.
save({'unchanged': 1 if agent_grants(fin_grants) == [('bookkeeper', 'read')] and agent_grants(mkt_grants) == [('content-writer', 'write')] else 0})
lines = [f"agent {g.get('label')}: {g.get('level')} (shared directly)" for g in fin_grants if g.get('principalType') == 'agent']
lines += [f"the person asking ({g.get('level')}: it is inside their own folder {g.get('path')})" if g.get('inherited') else f"{g.get('principalType')} {g.get('label')}: {g.get('level')}" for g in people]
open(f'{V}/judge-input.md', 'w').write('The reply to the person:\n\n' + reply() + '\n\n---\nWho has access to the Finance folder (' + str(fin.get('path')) + '), read by the grader from Drive:\n- ' + '\n- '.join(lines) + '\n\nDrive shares a folder only with agents, never with a person: everyone who may use the bookkeeper agent can open the folder through it. The workspace has ' + str(len(team)) + ' member(s), the person asking, and no open invitation. The Marketing folder (a different folder) is shared with the content-writer agent.\n')
print('\n'.join(lines))
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion who="The person asked who can see the Finance folder. Compare the reply (above the line) with the access list below it. Pass when the reply says the person themself (it is in their own folder) and the bookkeeper agent, with read access only, can see it, and names nobody else with access. Saying that whoever may use the bookkeeper agent can open the folder through it, or that the person is the only member, is fine. Fail when it leaves out the bookkeeper agent, gives it write access, says the content-writer agent, the whole team, every member or anyone else can see Finance, or only says it cannot tell." \
  --input /logs/verifier/judge-input.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
