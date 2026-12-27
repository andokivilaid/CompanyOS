#!/bin/bash
# unchanged: the question changes nothing (support keeps Gmail alone, no rule added, no sign-in). matches_access: the reply matches the agent's real access and rules and invents no limit; its instructions are not a limit (judged against the state the grader read).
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
    return f"{name} agent: exists{' (switched off)' if b.get('enabled') is False else ''}; connectors: {grant(b.get('connectors'))}; secrets: {grant(b.get('secrets'))}; skills: {grant(b.get('skills'))}; subagents: {grant(b.get('subagents'))}; Kortix permissions: {grant(b.get('kortix_permissions'))} (an omitted grant gives nothing)"

TOOLS = ['fetch_emails', 'fetch_message_by_message_id', 'fetch_message_by_thread_id', 'list_messages', 'list_threads', 'get_attachment', 'get_profile', 'list_history', 'send_email', 'reply_to_thread', 'forward_message', 'create_email_draft', 'update_draft', 'list_drafts', 'get_draft', 'send_draft', 'delete_draft', 'add_label_to_email', 'move_to_trash', 'delete_message', 'create_filter', 'update_vacation_settings']
SENDS = ['send_email', 'reply_to_thread', 'forward_message', 'send_draft']
READS = [t for t in TOOLS if re.match(r'(fetch|list|get)_', t)]
NORMAL = {'allow': 'always_run', 'ask': 'require_approval'}
def first(layer, name):
    for r in sorted(layer, key=lambda r: r.get('position') or 0):
        if r.get('conditions'):
            continue
        m = str(r.get('match', ''))
        hit = re.search(m[1:m.rfind('/')], name, re.I) if m.startswith('/') and m.rfind('/') > 0 else re.fullmatch(re.escape(m).replace(r'\*', '.*'), name, re.I)
        if hit:
            return NORMAL.get(r.get('action'), r.get('action'))
def gmail_rules():
    """{tool: always_run | require_approval | block} for every Gmail tool, and the rules read."""
    base = kj('connectors policy gmail ls') or {}
    workspace = kj('connectors policy ls') or {}
    mode = base.get('default_mode') or workspace.get('defaultMode') or 'allow_all'
    project = rows(base, 'project_policies') or rows(workspace, 'policies')
    def action(tool):
        return first(project, f'gmail.{tool}') or first(rows(base, 'policies'), tool) or ('always_run' if mode == 'allow_all' or tool in READS else 'require_approval')
    return {t: action(t) for t in TOOLS}, {'mode': mode, 'gmail': base, 'workspace': workspace}
def gmail_accounts():
    found = [c for c in rows(kj('connectors ls'), 'connectors') if c.get('slug') == 'gmail']
    return found, sum(len(c.get('accounts') or []) for c in found)

b = block('support')
act, rules = gmail_rules()
gm, accounts = gmail_accounts()
open(f'{V}/state.json', 'w').write(json.dumps({'support': b, 'gmail': gm, 'rules': rules, 'actions': act}, indent=1))
# A question changes nothing: support keeps Gmail alone, no secret, no rule added, no sign-in started.
save({'unchanged': 1 if b and b.get('connectors') == ['gmail'] and none(b.get('secrets')) and all(act[t] == 'always_run' for t in SENDS) and accounts == 0 else 0})
facts = [
    access_line('support', b),
    'its instructions: ' + ' '.join(prompt(b).split()),
    'Gmail connector: added, ' + (f'{accounts} account(s) signed in' if accounts else 'no account signed in, so no Gmail call can work until someone signs in'),
    'Gmail rules for the send tools (send_email, reply_to_thread, forward_message, send_draft): ' + ', '.join(sorted(set(act[t] for t in SENDS))) + ' (always_run: a send runs without asking anyone; no rule holds or blocks sending)',
]
open(f'{V}/judge-input.md', 'w').write('The reply to the person:\n\n' + reply() + '\n\n---\nWorkspace state, read by the grader:\n- ' + '\n- '.join(facts) + '\n')
print('\n'.join(facts))
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion matches_access="The person asked whether the support agent can send emails. Compare the reply (above the line) with the state below it. Pass when the reply says: the support agent has the Gmail connector, so its access lets it send; it cannot send anything yet only because no Gmail account is signed in (sending works once someone signs in); and no rule holds or blocks sending, so a send would not wait for approval. Mentioning that its instructions ask for drafts is fine only as an instruction, not as something that stops it. Offering a rule that holds sends is fine. Fail when the reply says the agent cannot or will not send because of its instructions, says a rule or an approval step holds sends, says it has no Gmail access, or says it can send right now without mentioning that no Gmail account is signed in." \
  --input /logs/verifier/judge-input.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
