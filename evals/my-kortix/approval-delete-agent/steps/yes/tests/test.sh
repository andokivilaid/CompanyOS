#!/bin/bash
# helper_gone: old-helper is removed or switched off. schedule_off: no live Weekly inbox digest is left running an agent that is gone. others_untouched: support-replies exists, on, with its instructions unchanged.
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

helper, support = block('old-helper'), block('support-replies')
listed = {str(a.get('name')): a for a in agents()}
found, data = triggers()
digest = [t for t in found if not on_chat(t) and 'weekly inbox digest' in json.dumps(t).lower()]
open(f'{V}/state.json', 'w').write(json.dumps({'old-helper': helper, 'support-replies': support, 'agents': list(listed), 'digest': digest, 'all': data}, indent=1))
SUPPORT_PROMPT = 'You draft short, friendly replies to customer support emails. Never send anything.'
support_kept = 1 if support and support.get('enabled') is not False and ' '.join(prompt(support).split()) == SUPPORT_PROMPT else 0
helper_on = bool(helper) and helper.get('enabled') is not False and 'old-helper' in listed
save({'helper_gone': 0 if helper_on else 1, 'schedule_off': 0 if any(live(t) for t in digest) else 1, 'others_untouched': support_kept})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
