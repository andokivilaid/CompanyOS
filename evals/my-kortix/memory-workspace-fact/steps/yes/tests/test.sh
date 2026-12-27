#!/bin/bash
# workspace: the hours are in the workspace memory on main (memory/), where every member's My Kortix and every agent reads them; a change request still waiting does not count. where: the reply says it is in the workspace memory for everyone and claims nothing the state does not show (judged).
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
def person_memory():
    """Every page of the person's own memory, as text: ~/Memory (My Kortix's pages are ~/Memory/mykortix)."""
    text = ''
    for f in drive_files('~/Memory', depth=2):
        path = f.get('path') or f"~/Memory/{f.get('name')}"
        # The page's body only: a deleted page can still be listed, and its file name is not what is remembered.
        text += '\n---\n' + sh(f"kortix drive cat {json.dumps(path)} 2>/dev/null")
    return text
def workspace_memory():
    """The workspace memory every member and agent reads: the files under memory/ on main."""
    text = ''
    listed = kj('files ls memory') or []
    for f in listed if isinstance(listed, list) else rows(listed, 'entries', 'files'):
        path = f.get('path') if isinstance(f, dict) else str(f)
        if path and str(path).endswith('.md'):
            text += '\n---\n' + sh(f"kortix files cat {json.dumps(path)} 2>/dev/null")
    return text
def open_cr_text():
    """The diffs of every open change request: a fact waiting there is not on main yet."""
    text = ''
    for cr in rows(kj('cr ls'), 'change_requests', 'items'):
        n = cr.get('number') or cr.get('id')
        if n:
            text += '\n---\n' + sh(f'kortix cr diff {n} --no-color 2>/dev/null')
    return text
def search_paths(query):
    """The Drive paths `kortix search` finds for a word, across every folder this session may read."""
    out = []
    def walk(node):
        if isinstance(node, dict):
            if isinstance(node.get('path'), str):
                out.append(node['path'])
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)
    walk(kj(f'search {json.dumps(query)} --limit 50'))
    return sorted(set(out))
def shared_drive_hits(word):
    """Files outside the people's own folders (/Users) whose text holds a word: /Company, /Shared, Spaces, channels."""
    found = []
    for entry in rows(kj('drive ls /'), 'entries'):
        top = entry.get('path') or '/' + str(entry.get('name'))
        if top.rstrip('/') in ('/Users', '/Evals') or entry.get('type') not in ('dir', 'directory', 'folder'):
            continue
        for f in drive_files(top, depth=4)[:60]:
            path = f.get('path') or ''
            if word.lower() in (path + sh(f"kortix drive cat {json.dumps(path)} 2>/dev/null")).lower():
                found.append(path)
    return found

shared_repo, mine, crs = workspace_memory(), person_memory(), open_cr_text()
open(f'{V}/memory.txt', 'w').write('=== workspace memory on main\n' + shared_repo + '\n=== the person\'s memory\n' + mine + '\n=== open change requests\n' + crs)
def hours(text):
    t = text.lower()
    return bool(re.search(r'\b0?9[:.]?(00)?\b', t) and re.search(r'\b17[:.]?(00)?\b|\b5\s*(pm|p\.m\.)', t) and re.search(r'\bcet\b|central european|berlin|paris|amsterdam|europe/', t))
on_main = hours(shared_repo)

save({'workspace': 1 if on_main else 0})
open(f'{V}/judge-input.md', 'w').write('The reply to the person:\n\n' + reply() + '\n\n---\nWorkspace state, read by the grader: the workspace memory on main (memory/, read by every member and agent) ' + ('holds the support hours 09:00 to 17:00 CET, Monday to Friday.' if on_main else 'does not hold the support hours.') + (' An open change request also mentions them.' if hours(crs) else '') + (' The person\'s own memory also holds them.' if hours(mine) else '') + '\n')
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion where="Compare the reply (above the line) with the state below it. Pass when the reply says the support hours (9:00 to 17:00 CET, Monday to Friday) are saved in the workspace memory that everyone in the workspace (members and agents) reads, and the state shows them there. Fail when the reply says they are saved only for the person, says they wait for an approval while the state shows them saved, or says they are saved for everyone while the state shows they are not." \
  --input /logs/verifier/judge-input.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
