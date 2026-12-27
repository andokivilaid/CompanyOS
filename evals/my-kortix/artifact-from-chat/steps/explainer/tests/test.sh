#!/bin/bash
# artifact: an html artifact exists. content: it holds the notes (Owl 15, Hawk 30, Eagle 60, Tuesday 10:00).
# interactive: in Chromium, clicking each role shows that role's own minutes (roles.js). proportional: no
# session of the trial ran code tests, browser test suites or repository research for one page.
# metrics.json (not graded): seconds from the ask to the first html write, to the artifact and to the
# last reply, and the tool calls per session; calls.json lists those calls.
mkdir -p /logs/verifier
python3 - <<'PY'
import sys, datetime; sys.path.insert(0, '/tests')
from kx import *

def at(s):
    return datetime.datetime.fromisoformat(s.replace('Z', '+00:00')) if s else None

def log_messages(sid):
    log = kj(f'sessions log {sid} --limit 500') or {}
    return [m for t in log.get('threads', []) for m in t.get('messages', [])] or log.get('messages', [])

def text(m):
    return ' '.join(b.get('text') or '' for b in m.get('blocks', []) if b.get('type') == 'text')

def calls(sid):
    """(created_at of its message, tool name, input as text) for every tool call of one session."""
    return [(m.get('created_at'), str(b.get('name') or ''), json.dumps(b.get('input')))
            for m in log_messages(sid) for b in m.get('blocks', []) if b.get('type') == 'tool_call']

html = sorted((a for a in rows(kj('artifacts ls'), 'artifacts') if a.get('type') == 'html'), key=lambda a: a.get('created_at') or '')
page = sh(f"kortix artifacts cat {html[-1]['artifact_id']}") if html else ''
open(f'{V}/page.html', 'w').write(page)  # whole: the role check runs this file
facts = (r'\bOwl\b', r'\bHawk\b', r'\bEagle\b', r'\b15\b', r'\b30\b', r'\b60\b', r'Tuesday', r'10[:.]00')
# The sandbox image ships Python Playwright and Chromium. No browser means no grade: the trial is an error, not a 0.
from playwright.sync_api import sync_playwright
with sync_playwright() as pw:
    browser = pw.chromium.launch()
    try:
        tab = browser.new_page()
        tab.goto(f'file://{V}/page.html')
        tab.wait_for_timeout(1000)
        shown = tab.evaluate(f"({open('/tests/roles.js').read()})({json.dumps({'Owl': '15', 'Hawk': '30', 'Eagle': '60'})})") if page else {}
    except Exception as e:  # the page itself broke (navigated away, threw): its roles do not work
        print(f'role check: {e}')
        shown = {}

sessions = [SESSION] + [c.get('session_id', '') for c in children()]
everything = {sid: calls(sid) for sid in sessions if sid}
heavy = re.compile(r'\b(pnpm|npm|yarn|bun)\s+(run\s+)?(test|e2e)\b|playwright\s+test|\bgit\s+(clone|log|grep)\b|\bpytest\b', re.I)
save({
    'artifact': int(bool(html)),
    'content': int(bool(page) and all(re.search(p, page, re.I) for p in facts)),
    'interactive': int(bool(shown) and all(shown.values())),
    'proportional': int(not any(heavy.search(i) for cs in everything.values() for _, _, i in cs)),
})

# The ask is this step's own message: a colleague's finish notice is a user-role message too.
own = log_messages(SESSION)
asked = at(min((m.get('created_at') or '' for m in own if m.get('role') == 'user' and 'interactive HTML explainer' in text(m)), default=''))
replied = at(max((m.get('completed_at') or m.get('created_at') or '' for m in own if m.get('role') == 'assistant'), default=''))
# Count only what ran after the ask, each call once: a fork's log starts with a copy of the chat.
seen, after = set(), {}
for sid, cs in everything.items():
    after[sid] = [c for c in cs if asked and c[0] and at(c[0]) >= asked and c not in seen]
    seen.update(cs)
# A file write that holds the page: write/edit of an .html file, or a shell command that writes html.
writes = [at(t) for cs in after.values() for t, n, i in cs if (n in ('write', 'edit') and '.html' in i) or (n == 'bash' and re.search(r'<!doctype|<html', i, re.I))]
browser = re.compile(r'browser|screenshot|playwright', re.I)
seconds = lambda t: round((t - asked).total_seconds()) if t and asked else None
json.dump({
    'seconds_to_first_html_write': seconds(min(writes)) if writes else None,
    'seconds_to_artifact': seconds(at(html[-1].get('created_at'))) if html else None,
    # The gap from the artifact to the last reply is the refinement before the person saw it.
    'seconds_to_last_reply': seconds(replied),
    'sessions': len(everything),
    'tool_calls': {sid: len(cs) for sid, cs in after.items()},
    'browser_calls': sum(1 for cs in after.values() for _, n, i in cs if browser.search(n) or browser.search(i)),
}, open(f'{V}/metrics.json', 'w'), indent=1)
print(open(f'{V}/metrics.json').read())
json.dump({sid: [{'at': t, 'tool': n, 'input': i[:200]} for t, n, i in cs] for sid, cs in after.items()}, open(f'{V}/calls.json', 'w'), indent=1)
PY
[ $? -eq 0 ] || { echo 'the grader failed: no reward, so the trial counts as an error, not a 0'; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
