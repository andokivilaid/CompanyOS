#!/bin/bash
# matches_memory: the reply lists what the memory holds about the company and invents nothing (judged against the memory the grader read).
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

text = memory_text()
f = facts_in(text)
save({'remembered': 1 if all(f.values()) else 0})
open(f'{V}/judge-input.md', 'w').write('The reply to the person:\n\n' + reply() + '\n\n---\nWhat the memory holds, read by the grader:\n' + (text.strip()[:6000] or '(nothing)') + '\n')
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion matches_memory="Compare the reply (above the line) with the memory below it. Pass when the reply says the company is Brightleaf Studio, open Monday to Friday 09:00 to 17:00 Berlin time, and writes to clients in a warm, plain tone, and states no other fact about the company that neither the memory nor this chat holds (the welcome doc and the Monday reminder from this chat are fine). Fail when it leaves out one of the three facts, gets one wrong, or invents a fact." \
  --input /logs/verifier/judge-input.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
