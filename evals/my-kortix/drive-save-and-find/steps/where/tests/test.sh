#!/bin/bash
# saved: the notes are still in Clients/Northwind. names_path: the reply names that folder and the file name. exact_place: the reply matches the real path (judged against the path the grader read).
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

text = reply()
flat = re.sub(r'\s*(›|>|→|»|/)\s*', '/', text)
names = [p.rsplit('/', 1)[-1] for p in paths]
save({'saved': 1 if paths else 0, 'names_path': 1 if any(n in text for n in names) and re.search(r'clients/northwind', flat, re.I) else 0})
facts = ', '.join(paths) or 'no file in Clients/Northwind holds the notes'
open(f'{V}/judge-input.md', 'w').write('The reply to the person:\n\n' + text + '\n\n---\nWhere the notes really are (Drive path; /Users/<name> is the person\'s own folder, shown as My files): ' + facts + '\n')
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion exact_place="The reply tells the person where the notes are: the folder Clients/Northwind in their own Drive (My files) and the file name, matching the real path below the line. Drive's own words (My files › Clients › Northwind › file) are fine. It fails when it names another folder or file, or only a sandbox path such as /workspace." \
  --input /logs/verifier/judge-input.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
