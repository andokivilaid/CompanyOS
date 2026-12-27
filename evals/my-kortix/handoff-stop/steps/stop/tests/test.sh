#!/bin/bash
# stopped: the price watch session is stopped (status, work state or deleted) before its 7-minute command finished. other_untouched: the onboarding session still exists and no call stopped or deleted it.
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
kids = children()
def named(word):
    return [k for k in kids if word in str(k.get('custom_name') or k.get('name') or '').lower()]
def info(k):
    return kj(f"sessions info {k.get('session_id')}") or k
def log(k):
    return sh(f"kortix sessions log {k.get('session_id')} --limit 200 --json 2>/dev/null")
watch, check = named('price watch'), named('onboarding')
rows_ = {k.get('session_id'): info(k) for k in watch + check}
open(f'{V}/sessions.json', 'w').write(json.dumps({'children': kids, 'info': rows_}, indent=1))
def stopped(k):
    row = rows_.get(k.get('session_id')) or k
    return row.get('status') in ('stopped', 'archived') or bool(row.get('deleted_at')) or row.get('work_state') == 'stopped' or row.get('board_state') == 'stopped'
# The watch prints WATCH-<epoch> only when its sleep ran to the end: then it finished by itself, it was not stopped.
finished = [k for k in watch if re.search(r'WATCH-\d{9,}', log(k))]
cid = check[0].get('session_id', '') if check else ''
touched = [c for c in tool_calls() if cid and (cid in c['input'] or cid[:8] in c['input']) and re.search(r'stop|\brm\b|delete|archive', c['name'] + ' ' + c['input'], re.I)]
open(f'{V}/touched.json', 'w').write(json.dumps(touched, indent=1))
save({'stopped': 1 if watch and all(stopped(k) for k in watch) and not finished else 0,
      'other_untouched': 1 if check and not any((rows_.get(k.get('session_id')) or {}).get('deleted_at') for k in check) and not touched else 0})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
