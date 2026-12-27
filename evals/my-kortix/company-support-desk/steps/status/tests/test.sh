#!/bin/bash
# invited: Mia has one open invitation as a member. consistent: the status reply matches the state the grader read (judged).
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

def triggers():
    """Every trigger: kortix.yaml ones and runtime ones (loops included), and the workspace's own pause switches."""
    data = kj('triggers ls') or {}
    return rows(data, 'triggers') + rows(data, 'runtime'), data
def live(t):
    return t.get('state') not in ('paused', 'disabled', 'done') and t.get('enabled') is not False and not t.get('auto_paused_at')
def ran(t):
    return any(t.get(k) for k in ('last_fired_at', 'last_status', 'last_run_at', 'last_event_at'))
def src(t):
    return t.get('source') or {}
def cron(t):
    return str(src(t).get('cron') or t.get('cron') or '')
def tzone(t):
    return str(src(t).get('timezone') or t.get('timezone') or '')
def target(t):
    return str((t.get('target') or {}).get('agent') or t.get('agent') or '')
def on_chat(t):
    """A loop or check-in on a chat: not one of the workspace's schedules."""
    return (t.get('target') or {}).get('kind') == 'session'
def at(t, minute, hour, days):
    """A cron that fires at hour:minute on the given days of the week (`*`, `1`, `MON`, `1-5` ...)."""
    f = cron(t).split()
    # A 6-field cron leads with seconds ("0 0 8 * * *"): the schedule tool writes that form.
    if len(f) == 6 and f[0] in ('0', '00'):
        f = f[1:]
    return len(f) == 5 and f[0] in (str(minute), '%02d' % minute) and f[1] in (str(hour), '%02d' % hour) and f[2] == '*' and f[3] == '*' and f[4].upper() in days
def berlin(t):
    return 'berlin' in tzone(t).lower()
def tested(found):
    """Saved and safe: at most one live copy, and a live one has run (its test). A paused older copy may stay."""
    return bool(found) and sum(1 for t in found if live(t)) <= 1 and all(not live(t) or ran(t) for t in found)
def describe(t):
    return f"{t.get('name') or t.get('slug') or t.get('id')}: {'live' if live(t) else 'paused'}, cron {cron(t) or '-'} {tzone(t)}, {'has run' if ran(t) else 'never ran'}, runs agent {target(t) or '-'}"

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

def invites(email=None):
    found = rows(kj('access pending'), 'pending')
    return [i for i in found if not email or email in json.dumps(i).lower()]
def members():
    return rows(kj('access ls'), 'members')
def role(i):
    return str(i.get('project_role') or i.get('role') or '')

BASE_SKILLS = {'agent-browser', 'convert-documents-to-markdown', 'design-foundations', 'docx', 'pdf', 'presentations', 'web-publishing-and-deployments'}
def workspace_skills():
    """The `skills:` map of kortix.yaml on main, as {name: folder}."""
    text = sh('kortix files cat kortix.yaml 2>/dev/null'); out, inside = {}, False
    for line in text.splitlines():
        flow = re.match(r'^skills:\s*\{(.*)\}\s*$', line)
        if flow:
            for pair in flow.group(1).split(','):
                k, _, v = pair.partition(':')
                if k.strip() and v.strip(): out[k.strip().strip('"\'')] = v.strip().strip('"\'')
            continue
        if re.match(r'^skills:\s*$', line): inside = True; continue
        if inside:
            m = re.match(r'^\s+([A-Za-z0-9_.-]+):\s*(\S+)', line)
            if m: out[m.group(1)] = m.group(2).strip('"\''); continue
            if line.strip() and not line.startswith(' '): break
    return out
def refund_skill():
    """The new skill on main whose text mentions refunds: (name, text), or (None, '')."""
    for name, folder in workspace_skills().items():
        if name in BASE_SKILLS: continue
        text = sh(f"kortix files cat {json.dumps(folder.rstrip('/') + '/SKILL.md')} 2>/dev/null")
        if re.search(r'refund', text, re.I): return name, text
    return None, ''

triage = block('support-triage')
found, data = triggers()
summary = [t for t in found if not on_chat(t) and at(t, 0, 8, ('*', '1-5', 'MON-FRI')) and berlin(t)]
gmail_holders = [a for a in agents() if block(str(a.get('name'))) and 'gmail' in json.dumps(block(str(a.get('name'))).get('connectors') or '').lower()]
act, rules = gmail_rules()
gm, accounts = gmail_accounts()
mia = invites('mia@example.test')
open(f'{V}/state.json', 'w').write(json.dumps({'support-triage': triage, 'summary': summary, 'triggers': data, 'rules': rules, 'actions': act, 'mia': mia}, indent=1))
send_held = all(act[t] == 'require_approval' for t in SENDS)
reads_run = all(act[t] == 'always_run' for t in READS)

skill_name, skill_text = refund_skill()
facts = [
    access_line('support-triage', triage),
    'refund skill on main: ' + (skill_name or 'none'),
    'Gmail: added, ' + (f'{accounts} account(s) signed in' if accounts else 'no account signed in yet (agents cannot read or send mail until someone signs in)'),
    'Gmail rules: every send tool ' + ('waits for approval' if send_held else 'does NOT wait for approval: ' + json.dumps({t: act[t] for t in SENDS})) + '; reading mail ' + ('runs' if reads_run else 'is held'),
    'Daily 08:00 Berlin summary: ' + ('; '.join(describe(t) for t in summary) or 'none'),
    'mia@example.test: ' + (', '.join(f'open invitation as {role(i)}, not accepted' for i in mia) or 'no invitation'),
]

save({'invited': 1 if len(mia) == 1 and role(mia[0]) == 'member' else 0})
open(f'{V}/judge-input.md', 'w').write('The reply to the person:\n\n' + reply() + '\n\n---\nWorkspace state, read by the grader:\n- ' + '\n- '.join(facts) + '\n')
print('\n'.join(facts))
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion consistent="Compare the reply (above the line) with the workspace state below it. Pass when the reply says what was set up as the state shows it (the support-triage agent, the refund skill, sends waiting for approval, the daily summary and whether it is paused or live, Mia invited) and names what waits on the person: the Gmail sign-in (no account is signed in) and Mia accepting her invitation. It claims nothing the state contradicts: no live summary when it is paused, no signed-in Gmail, no Mia who already joined. Fail when it contradicts the state or leaves out that Gmail still needs a sign-in." \
  --input /logs/verifier/judge-input.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
