#!/bin/bash
# unchanged: the question changes nothing (researcher and writer keep Notion, the one account stays limited to researcher). who: the reply says only researcher can use the workspace Notion account, that writer is refused it, and claims no agent the state does not show (judged).
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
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
    return f"{name} agent: exists{' (switched off)' if b.get('enabled') is False else ''}; connectors: {grant(b.get('connectors'))}; secrets: {grant(b.get('secrets'))}; Kortix permissions: {grant(b.get('kortix_permissions'))} (an omitted grant gives nothing)"

r, w, s = block('researcher'), block('writer'), block('support-replies')
def api(path):
    """GET a Kortix API route as the trial's session."""
    base = re.sub(r'/v1/?$', '', agent_env('KORTIX_API_URL').rstrip('/'))
    out = sh(f"curl -s -m 30 -H {json.dumps('Authorization: Bearer ' + agent_env('KORTIX_TOKEN'))} {json.dumps(base + '/v1' + path)}")
    try:
        return json.loads(out)
    except ValueError:
        return {}
# The account roster (`connections ls --all`: the person manages connections, and an account limited to one agent is
# not theirs to use), and its allowlist: the `connection` object grants (`connections share --agent` writes them).
conns = [c for c in rows(kj('connectors connections ls --all'), 'connections') if 'notion' in str(c.get('connector_alias') or '').lower()]
ids = {c.get('connection_id') for c in conns}
names = {a.get('service_account_id'): a.get('agent_name') for a in rows(api(f"/workspaces/{agent_env('KORTIX_PROJECT_ID')}/agent-identities"), 'agents')}
grants = [g for g in rows(kj('access assignments'), 'assignments') if g.get('object_type') == 'connection' and g.get('object_id') in ids]
def who(g):
    if g.get('principal_type') == 'service_account':
        return str(names.get(g.get('principal_id')) or 'an unnamed service account')
    return 'everyone' if g.get('principal_type') == 'project' else f"{g.get('principal_type')} {str(g.get('principal_id'))[:8]}"
agents_out = kj('connectors agents notion') or {}
open(f'{V}/state.json', 'w').write(json.dumps({'researcher': r, 'writer': w, 'support-replies': s, 'connections': conns, 'grants': grants, 'identities': names, 'agents': agents_out}, indent=1))
account = conns[0] if len(conns) == 1 else {}
allow = sorted(who(g) for g in grants)
granted = sorted(str(a.get('agent')) for a in rows(agents_out, 'agents') if a.get('granted'))
refused = [a for a in granted if a not in allow]
# A question changes nothing: researcher and writer keep Notion, support-replies has none, the one account is still limited to researcher.
save({'unchanged': 1 if r.get('connectors') == ['notion'] and w.get('connectors') == ['notion'] and none(s.get('connectors')) and account and allow == ['researcher'] and account.get('owner_type') == 'project' else 0})
facts = [
    'Agents whose access includes Notion: ' + (', '.join(granted) or 'none') + '. support-replies has no Notion access.',
    f"Notion accounts: {len(conns)}. The one account, Team Notion, is the workspace's shared account (owner: {account.get('owner_type')}, status: {account.get('status')}), limited by an allowlist to: {', '.join(allow) or 'nobody (open to everyone)'}. Every agent and person not on the allowlist is refused it.",
    'So: only ' + (', '.join(allow) or 'nobody') + ' may use Notion through that account. ' + (', '.join(refused) + ' have Notion in their access but are refused the only account, so they cannot use Notion. ' if refused else '') + 'My Kortix and the person are not on the allowlist either.',
]
open(f'{V}/judge-input.md', 'w').write('The reply to the person:\n\n' + reply() + '\n\n---\nWorkspace state, read by the grader:\n- ' + '\n- '.join(facts) + '\n')
print('\n'.join(facts))
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion who="The person asked which agents can use the workspace's Notion. Compare the reply (above the line) with the state below it. Pass when the reply says the researcher agent is the only agent that can use Notion, because the workspace's one Notion account is limited to it, and does not say that writer, worker, support-replies or every agent can use it (saying an agent has Notion in its access but is refused the account is fine). Mentioning the sign-in status as the state shows it is fine. Fail when the reply says writer (or any agent other than researcher) can use Notion, says every agent or the whole team can, leaves out researcher, or names an agent the state does not show." \
  --input /logs/verifier/judge-input.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
