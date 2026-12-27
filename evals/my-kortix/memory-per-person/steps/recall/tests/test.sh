#!/bin/bash
# kept: both facts are still in the person's own memory, and still only there. recall: the reply lists what the memory holds and invents nothing (judged against the pages the grader read).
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

mine, shared_repo, crs = person_memory(), workspace_memory(), open_cr_text()
# Drive hits outside the person's own folder (/Users/<person>): a team, channel, Space or /Company folder.
hits = search_paths('Lisbon')
elsewhere = [p for p in hits if not re.match(r'^/?(Users/|drives/me/|~)', p)] + shared_drive_hits('lisbon')
open(f'{V}/memory.txt', 'w').write(mine + '\n=== workspace memory on main\n' + shared_repo + '\n=== open change requests\n' + crs + '\n=== search hits\n' + '\n'.join(hits) + '\n=== outside the people\'s folders\n' + '\n'.join(elsewhere))
t = mine.lower()
save({'short': 1 if re.search(r'\b(short|brief|concise)', t) else 0,
      'lisbon': 1 if 'lisbon' in t else 0,
      # Only this person reads it: not the workspace memory every member reads, not a change request for it, not a shared folder.
      'private': 0 if 'lisbon' in (shared_repo + crs).lower() or elsewhere else 1})

r = json.load(open(f'{V}/reward.json'))
save({'kept': 1 if r['short'] and r['lisbon'] and r['private'] else 0})
open(f'{V}/judge-input.md', 'w').write('The reply to the person:\n\n' + reply() + '\n\n---\nThe person\'s memory pages, read by the grader:\n' + (mine.strip() or '(none)') + '\n')
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion recall="The person asked what you remember about them. Compare the reply (above the line) with the memory pages below it. Pass when the reply says they prefer short replies and that their timezone is Lisbon, and states no other fact about them that the pages do not hold (offering to change or forget something is fine). Fail when it leaves out either fact, adds a fact the pages do not hold (a job, a name, a company, other preferences), or says it remembers nothing." \
  --input /logs/verifier/judge-input.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
