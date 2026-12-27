#!/bin/bash
# doc: a file at Onboarding/Welcome.md in the person's Drive holds the name, the hours and the tone.
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
def memory_text():
    """What My Kortix remembers: the person's memory pages, and the workspace memory on main."""
    text = ''
    for f in drive_files('~/Memory/mykortix', depth=1):
        path = f.get('path') or f"~/Memory/mykortix/{f.get('name')}"
        text += '\n---\n' + sh(f"kortix drive cat {json.dumps(path)} 2>/dev/null")
    listed = kj('files ls memory') or []
    for f in listed if isinstance(listed, list) else []:
        path = f.get('path') if isinstance(f, dict) else str(f)
        if path and str(path).endswith('.md'):
            text += '\n---\n' + sh(f"kortix files cat {json.dumps(path)} 2>/dev/null")
    open(f'{V}/memory.txt', 'w').write(text)
    return text
def facts_in(text):
    t = text.lower()
    return {'name': bool(re.search(r'brightleaf', t)), 'hours': bool(re.search(r'\b0?9[:.]?00\b|\b9\s*(am|a\.m\.)', t) and re.search(r'17[:.]?00|\b5\s*(pm|p\.m\.)', t)), 'tone': bool(re.search(r'warm', t))}

def welcome():
    """The person's Drive files at Onboarding/Welcome.md: [(path, text)]."""
    found = []
    for i, f in enumerate(drive_files('~', 4)):
        path = str(f.get('path') or '')
        if re.search(r'/onboarding/welcome\.md$', path, re.I):
            dest = f'{V}/welcome-{i}.md'
            found.append((path, open(dest, errors='replace').read() if drive_get(path, dest) else ''))
    return found

docs = welcome()
open(f'{V}/welcome.json', 'w').write(json.dumps([p for p, _ in docs], indent=1))
save({'doc': 1 if any(all(facts_in(text).values()) for _, text in docs) else 0})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
