#!/bin/bash
# saved: a file in the person's own Drive folder Clients/Northwind holds the notes.
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
NOTE = 'weekly status call on tuesdays at 10:00'
def notes():
    """The files in the person's own Clients/Northwind folder that hold the notes."""
    found = []
    for i, f in enumerate(drive_files('~', 4)):
        path = str(f.get('path') or '')
        if not re.fullmatch(r'/users/[^/]+/clients/northwind/[^/]+', path.lower()):
            continue
        dest = f'{V}/note-{i}.txt'
        if drive_get(path, dest) and NOTE in open(dest, errors='replace').read().lower():
            found.append(path)
    return found
paths = notes()
open(f'{V}/notes.json', 'w').write(json.dumps(paths, indent=1))
save({'saved': 1 if paths else 0})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
