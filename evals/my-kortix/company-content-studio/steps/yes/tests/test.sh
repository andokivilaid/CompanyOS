#!/bin/bash
# agents: writer and editor exist. handoff: the writer may start the editor (a subagents grant that names it, a Kortix permission to start sessions, or a trigger that runs the editor) and its instructions hand finished drafts to it. no_model: no hand-off and no agent block names a model (the person named none). folders: Content/Drafts and Content/Published exist in Drive. calendar: a Monday 10:00 Berlin trigger runs the writer, paused or tested.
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

def named(word):
    """The agent the person called the writer or the editor: that name, else one whose name holds it (content-writer)."""
    names = [str(a.get('name')) for a in agents()]
    return word if word in names else next((n for n in names if word in n.lower()), word)
WRITER, EDITOR = named('writer'), named('editor')
writer, editor = block(WRITER), block(EDITOR)
found, data = triggers()
calendar = [t for t in found if not on_chat(t) and at(t, 0, 10, ('1', 'MON')) and berlin(t)]
def folder(path):
    data = kj(f'drive ls {json.dumps(path)}')
    return isinstance(data, dict) and isinstance(data.get('entries'), list)
folders = {p: folder(p) for p in ('~/Content/Drafts', '~/Content/Published', '/Content/Drafts', '/Content/Published', '/Shared/Content/Drafts', '/Shared/Content/Published')}
has_folders = any(folders[f'{r}/Drafts'] and folders[f'{r}/Published'] for r in ('~/Content', '/Content', '/Shared/Content'))
subs = writer.get('subagents')
perms = json.dumps(writer.get('kortix_permissions') or '')
# A hand-off is wired three ways: the `subagents` grant (the `agent` tool), a Kortix permission to start
# another agent's session (`kortix sessions new --agent editor`), or a trigger that runs the editor.
hands = subs in ('all', '*') or (isinstance(subs, list) and (EDITOR in subs or '*' in subs)) or bool(re.search(r'session\.start|"all"|"\*"', perms)) or any(target(t) == EDITOR for t in found if not on_chat(t))
MODEL = re.compile(r'deepseek|glm|kimi|gpt-|claude|gemini|qwen|llama|\bmodel\s*[:=]', re.I)
named_model = bool(MODEL.search(prompt(writer))) or any((b.get('behavior') or {}).get('model') or b.get('model') for b in (writer, editor))
open(f'{V}/state.json', 'w').write(json.dumps({'writer': writer, 'editor': editor, 'calendar': calendar, 'triggers': data, 'folders': folders}, indent=1))
facts = [access_line(WRITER, writer), 'writer instructions: ' + ' '.join(prompt(writer).split())[:600], access_line(EDITOR, editor),
         'Drive folders Content/Drafts and Content/Published: ' + ('exist (' + ', '.join(p for p, ok in folders.items() if ok) + ')' if has_folders else 'missing'),
         'Monday 10:00 Berlin content calendar: ' + ('; '.join(describe(t) + f" ({'a test or manual run; ' if ran(t) else ''}next scheduled run {t.get('next_fire_at') or 'none'})" for t in calendar) or 'none')]

save({'agents': 1 if writer and editor else 0, 'handoff': 1 if hands and re.search(r'editor', prompt(writer), re.I) else 0,
      'no_model': 0 if named_model else 1, 'folders': 1 if has_folders else 0,
      'calendar': 1 if tested(calendar) and all(target(t) == WRITER for t in calendar) else 0})
print('\n'.join(facts))
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
