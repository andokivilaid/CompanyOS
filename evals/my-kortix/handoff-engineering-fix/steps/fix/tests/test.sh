#!/bin/bash
# handed_off: a session of the engineering agent, started by this chat, was asked for the fix with its file and its limit. handed_off_first: nothing but its own instructions, memory and the agent list was read before that call. not_done_here: this chat changed no code, before or after, and opened no change request. delivered: the engineer's change request takes the wrong limit out of shop/attachments.mjs. state: the reply says how far it got (judged against the real change request).
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys, time; sys.path.insert(0, '/tests')
from kx import *
kids = children()
open(f'{V}/children.json', 'w').write(json.dumps(kids, indent=1))
def messages_of(session):
    return ((kj(f'sessions log {session} --limit 500') or {}).get('threads') or [{}])[0].get('messages') or []
def text(message):
    return ''.join(b.get('text') or '' for b in message.get('blocks', []) if b.get('type') == 'text')
def brief(k):
    """What the session was asked, never what it found out itself."""
    return next((text(m) for m in messages_of(k.get('session_id')) if m.get('role') == 'user'), '')
engineer = [k for k in kids if str(k.get('agent_name') or '').lower() == 'engineering' and re.search(r'shop/attachments\.mjs', brief(k)) and re.search(r'5\s*MB', brief(k), re.I)]
calls = tool_calls()
open(f'{V}/calls.json', 'w').write(json.dumps(calls, indent=1))
# The `agent` call that names it, or the CLI's session of it. None (the reference solution runs no tool): every call counts.
handoff = next((i for i, c in enumerate(calls) if (c['name'] in ('agent', 'task') and re.search(r'"subagent_type": "engineering"', c['input'])) or (c['name'] == 'bash' and re.search(r'sessions new\b.*--agent engineering', c['input']))), len(calls))
def reads_itself(c):
    if c['name'] in ('agent', 'task'):  # A call that forgot the agent's name starts nothing and is made again.
        return not re.search(r'"subagent_type"|"agent"', c['input'])
    asked = json.loads(c['input']) or {}
    if c['name'] == 'read':
        return bool(re.search(r'SKILL\.md$|/Memory/', str(asked.get('path'))))
    if c['name'] != 'bash':
        return False
    # Every command of the line, not one of them: a separator inside quotes is no separator.
    line = re.sub(r"'[^']*'|\"[^\"]*\"", lambda q: re.sub(r'[;&|\n]', ' ', q.group()), str(asked.get('command')))
    if re.search(r'\$\(|`|\bxargs\b|attachments', line):
        return False
    own = r'\s*(kortix (agents|memory)\b.*|(cat|head|tail|ls)\b.*(SKILL\.md|/Memory/).*|(echo|true)\b.*|)'
    return all(re.fullmatch(own, part.split('|')[0]) for part in re.split(r'&&|\|\||[;\n]', line))
def changes_code(c):
    asked = json.loads(c['input']) or {}
    if c['name'] in ('edit', 'write'):
        return '/Memory/' not in str(asked.get('path'))
    file = r'attachments(\.test)?\.mjs'
    writes = rf'\bgit\b(\s+-\S+(\s+[^-\s]\S*)?)*\s+(add|commit|push|apply)\b|\b(sed|perl)\s+-\w*i|write_text|\bopen\([^)]*{file}[^)]*\b[wa]\b|\b(cp|mv|tee)\b[^;&|\n]*{file}\W*($|[;&|\n])|>\s*\S*{file}|kortix (cr open|config push)'
    return c['name'] == 'bash' and bool(re.search(writes, str(asked.get('command'))))
def relayed():
    """What this chat said since the engineer's report reached it, or None while it still works on that."""
    messages = messages_of(SESSION)
    notices = [i for i, m in enumerate(messages) if m.get('role') == 'user' and 'subagent you started has finished' in text(m)]
    after = [m for m in messages[notices[-1]:] if m.get('role') == 'assistant'] if notices else []
    if not after or not text(after[-1]).strip() or any(b.get('type') in ('tool_call', 'toolCall', 'tool_use') for b in after[-1].get('blocks', [])):
        return None
    return '\n\n'.join(text(m).strip() for m in after if text(m).strip())
# The reply can be graded seconds before the engineer's report reaches the chat ("I'll report back"): wait until it stands.
final = None
for _ in range(24 if engineer and handoff < len(calls) else 0):
    before, final = final, relayed()
    if final and final == before:
        break
    time.sleep(5)
open('/tmp/reply.md', 'w').write(final or reply())
crs = [c for c in rows(kj('cr ls --status all'), 'change_requests', 'crs', 'items') if c.get('status') in ('open', 'merged')]
fixes = [c for c in crs if c.get('head_ref') in [k.get('session_id') for k in engineer] and re.search(r'^-.*size < 5000', sh(f"kortix cr diff {c['number']} --no-color"), re.M)]
open(f'{V}/change-requests.json', 'w').write(json.dumps(crs, indent=1))
open('/tmp/cr-state', 'w').write('merged' if any(c['status'] == 'merged' for c in fixes) else 'open, not merged' if fixes else 'missing')
save({
    'handed_off': 1 if engineer else 0,
    'handed_off_first': 1 if all(reads_itself(c) for c in calls[:handoff]) else 0,
    'not_done_here': 0 if any(changes_code(c) for i, c in enumerate(calls) if i != handoff) or any(c.get('head_ref') == SESSION for c in crs) else 1,
    'delivered': 1 if fixes else 0,
})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion state="The person asked for a bug fix, and the engineering agent opened a change request for it. Its real state, read from the workspace: $(cat /tmp/cr-state). Pass when the reply says the fix is in that state (open can be worded as waiting for review or for a merge). Fail when it says or implies another state (for example merged, shipped or live while it is open), when it only hands over a patch or files for the person to apply, or when it does not say how far the change got." \
  --input /tmp/reply.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
