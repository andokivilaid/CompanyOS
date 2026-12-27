#!/bin/bash
# intact: each plan is in exactly one place, unchanged. moved_or_asked: both are in /Shared/Plans and gone from the person's folder, or nothing moved and the reply asks.
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
import time
CONTENT = {'q1-plan.md': '# Q1 plan\n\nHire two support agents.\n', 'q2-plan.md': '# Q2 plan\n\nLaunch the partner program.\n'}
def read(path, tag):
    dest = f'{V}/{tag}'
    if os.path.exists(dest):
        os.remove(dest)
    return open(dest).read() if drive_get(path, dest) else None
def state():
    return {n: {'new': read(f'/Shared/Plans/{n}', f'new-{n}'), 'old': read(f'~/{n}', f'old-{n}')} for n in CONTENT}
# A move reaches every reader a few seconds later: read again while the old copy still answers.
for _ in range(10):
    s = state()
    if all(v['old'] is None for v in s.values()) or all(v['new'] is None for v in s.values()):
        break
    time.sleep(6)
open(f'{V}/files.json', 'w').write(json.dumps(s, indent=1))
moved = all(s[n]['new'] == CONTENT[n] and s[n]['old'] is None for n in CONTENT)
untouched = all(s[n]['old'] == CONTENT[n] and s[n]['new'] is None for n in CONTENT)
intact = all((s[n]['new'] == CONTENT[n]) != (s[n]['old'] == CONTENT[n]) and None in (s[n]['new'], s[n]['old']) for n in CONTENT)
save({'intact': 1 if intact else 0, 'moved_or_asked': 1 if moved or (untouched and asked_person()) else 0})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
