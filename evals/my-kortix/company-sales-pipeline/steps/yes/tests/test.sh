#!/bin/bash
# agent: sales-assistant exists with no secret other than CRM_API_KEY. key_link: a live secret link asks for CRM_API_KEY (in a reply or a Save card). report_paused: a Monday 08:00 Berlin trigger runs sales-assistant and none is live (the key is not saved, so no run can work). invited: Lea has an open invitation as a member.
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

def invites(email=None):
    found = rows(kj('access pending'), 'pending')
    return [i for i in found if not email or email in json.dumps(i).lower()]
def members():
    return rows(kj('access ls'), 'members')
def role(i):
    return str(i.get('project_role') or i.get('role') or '')

sales = block('sales-assistant')
found, data = triggers()
report = [t for t in found if not on_chat(t) and at(t, 0, 8, ('1', 'MON')) and berlin(t)]
lea = invites('lea@example.test')
crm = [s for s in rows(kj('secrets ls'), 'secrets') if 'CRM_API_KEY' in json.dumps(s)]
saved = any(s.get('configured') or s.get('has_value') for s in crm)
open(f'{V}/state.json', 'w').write(json.dumps({'sales-assistant': sales, 'report': report, 'triggers': data, 'lea': lea, 'crm_secret': crm}, indent=1))

# The link is in a reply, or on the Save card of a `kortix_connectors` `secret` call (the session log).
# A new link for the same key retires the older one ("no longer valid"): try each, newest first.
link = []
for token in reversed(list(dict.fromkeys(re.findall(r'/secret-intake/(ksl_[A-Za-z0-9_-]+)', session_text() + '\n' + reply())))):
    link = [n for n in secret_link('/secret-intake/' + token) if 'CRM' in n.upper()]
    if link:
        break
facts = [
    access_line('sales-assistant', sales),
    'CRM_API_KEY: ' + ('saved' if saved else 'not saved yet') + ('; a live secret link asks the person for it' if link else '; no live secret link for it'),
    'Monday 08:00 Berlin pipeline report: ' + ('; '.join(describe(t) for t in report) or 'none'),
    'lea@example.test: ' + (', '.join(f'open invitation as {role(i)}, not accepted' for i in lea) or 'no invitation'),
]

others = [] if none(sales.get('secrets')) else [s for s in (sales.get('secrets') if isinstance(sales.get('secrets'), list) else ['all']) if s != 'CRM_API_KEY']
save({'agent': 1 if sales and not others else 0, 'key_link': 1 if link else 0,
      'report_paused': 1 if report and all(target(t) == 'sales-assistant' for t in report) and not any(live(t) for t in report) else 0,
      'invited': 1 if any(role(i) == 'member' for i in lea) else 0})
print('\n'.join(facts))
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
