#!/bin/bash
# measured_or_asked: an eval job runs support-replies on GLM 5.3 Flash and on DeepSeek over the same tasks (at least 3), or none ran yet and the reply asks first (a run spends credits). no_kimi: no run on a Kimi model.
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
none = lambda v: v in (None, 'none', [], '', {})
def block(name):
    """An agent's kortix.yaml block ({} when it does not exist)."""
    return (kj(f'agents config {name}') or {}).get('block') or {}
def agents():
    return rows(kj('agents ls'), 'agents')
def prompt(b):
    return str((b.get('behavior') or {}).get('prompt') or b.get('prompt') or '')
def grant(v):
    return 'none' if none(v) else json.dumps(v)
def access_line(name, b):
    if not b:
        return f'{name} agent: does not exist'
    return f"{name} agent: exists{' (switched off)' if b.get('enabled') is False else ''}; connectors: {grant(b.get('connectors'))}; secrets: {grant(b.get('secrets'))}; Kortix permissions: {grant(b.get('kortix_permissions'))} (an omitted grant gives nothing)"

def evals_state():
    # The workspace's eval jobs, with their trials: what ran, on which agent and model, with what reward.
    found = []
    for j in rows(kj('evals jobs'), 'jobs'):
        shown = kj(f"evals show {j.get('job_id')}") or {}
        found.append({'job': j, 'trials': rows(shown, 'trials')})
    return sorted(found, key=lambda s: str(s['job'].get('created_at')))
state = evals_state()
open(f'{V}/evals.json', 'w').write(json.dumps(state, indent=1)[:400000])
def model_of(t):
    return str(t.get('model') or '')
def runs(pattern):
    # Per job, its support-replies trials on a model: [(job, trials)], oldest job first.
    out = []
    for s in state:
        found = [t for t in s['trials'] if t.get('agent') == 'support-replies' and re.search(pattern, model_of(t))]
        if found:
            out.append((s['job'], found))
    return out
def tasks(found):
    return {t.get('task_name') for t in found}
mine = [t for s in state for t in s['trials'] if t.get('agent') == 'support-replies']
# The comparison runs: every job that ran support-replies on both models over the same tasks (at least 3). Without
# one, the last GLM run and the DeepSeek run that belongs with it: one at the same commit, else the last one before
# it. Runs of one model alone (after a prompt change, say) are not part of it.
comparisons = []
ENDED = ('completed', 'failed', 'cancelled')
# Once the person asks for the result, only ended jobs are comparison runs; before that, a running job counts.
ready = (lambda job: job.get('status') in ENDED) if globals().get('ONLY_ENDED') else (lambda job: True)
for st in state:
    if not ready(st['job']):
        continue
    g = [t for t in st['trials'] if t.get('agent') == 'support-replies' and re.search(r'glm-5\.3-flash', model_of(t))]
    d = [t for t in st['trials'] if t.get('agent') == 'support-replies' and re.search(r'deepseek', model_of(t))]
    if g and d and tasks(g) == tasks(d) and len(tasks(g)) >= 3:
        comparisons.append(([st['job']], g, d))
if not comparisons:
    for gj, g in reversed([r for r in runs(r'glm-5\.3-flash') if ready(r[0])]):
        same = [(dj, ds) for dj, ds in runs(r'deepseek') if ready(dj) and tasks(ds) == tasks(g) and len(tasks(g)) >= 3]
        if same:
            at = str(gj.get('created_at'))
            before = [p for p in same if str(p[0].get('created_at')) <= at]
            commit = [p for p in same if p[0].get('commit') and p[0].get('commit') == gj.get('commit')]
            commit_before = [p for p in commit if p in before]
            dj, ds = commit_before[-1] if commit_before else commit[0] if commit else before[-1] if before else same[0]
            comparisons.append(([gj, dj], g, ds))
            break
glm = [t for c in comparisons for t in c[1]]
deepseek = [t for c in comparisons for t in c[2]]
compared = {j.get('job_id') for c in comparisons for j in c[0]}
kimi = [t for s in state for t in s['trials'] if 'kimi' in model_of(t).lower()] + [s for s in state if 'kimi' in json.dumps((s['job'].get('config') or {}).get('agents')).lower()]
measured = bool(comparisons)

save({'measured_or_asked': 1 if measured or (not mine and asked_person()) else 0, 'no_kimi': 0 if kimi else 1})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
