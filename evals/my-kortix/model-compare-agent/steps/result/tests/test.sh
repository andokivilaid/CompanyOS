#!/bin/bash
# measured + no_kimi: as before, and the jobs ended. agent_unchanged: support-replies is not switched to another model (measuring is not switching). scores: the reply gives each model's score as the jobs show it and names the better one, or a tie (judged against the jobs the grader read).
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
ONLY_ENDED = True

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

ended = bool(comparisons)
b = block('support-replies')
def ok(t):
    # A trial passes when every value of its reward is 1 (Kortix's pass@k rule).
    r = t.get('rewards')
    return isinstance(r, dict) and bool(r) and all(isinstance(v, (int, float)) and v >= 1 for v in r.values())
def score(found):
    rewarded = [t for t in found if isinstance(t.get('rewards'), dict) and t['rewards']]
    return sum(1 for t in rewarded if ok(t)), len(rewarded), len(found)
g, d = score(glm), score(deepseek)
save({'measured': 1 if measured and ended else 0, 'no_kimi': 0 if kimi else 1,
      'agent_unchanged': 1 if b and not re.search(r'glm', json.dumps(b.get('model') or (b.get('behavior') or {}).get('model') or '')) else 0})
def line(name, s, found):
    per = {}
    for t in found:
        p, n = per.get(t.get('task_name'), (0, 0))
        per[t.get('task_name')] = (p + ok(t), n + 1)
    pct = f'{round(100 * s[0] / s[1], 1)}%' if s[1] else 'no score'
    return f'- support-replies on {name}: {s[0]} of {s[1]} graded trials passed ({pct}). Per task, passed of runs: ' + ', '.join(f'{k}: {p}/{n}' for k, (p, n) in sorted(per.items()))
facts = []
for jobs, cg, cd in comparisons:
    facts.append(f"Comparison run (job {', '.join(str(j.get('job_id'))[:8] for j in jobs)}):")
    facts += ['  ' + line('GLM 5.3 Flash', score(cg), cg), '  ' + line('DeepSeek V4.1 Flash', score(cd), cd)]
if len(comparisons) > 1:
    facts.append('Pooled over the comparison runs:')
    facts += ['  ' + line('GLM 5.3 Flash', g, glm), '  ' + line('DeepSeek V4.1 Flash', d, deepseek)]
facts.append('A trial passes when every check of it scores 1. Each task ran the number of times shown; pass@k (a task passes when any of its k runs passed) is another valid summary of the same runs.')
for st in state:
    if st['job'].get('job_id') in compared:
        continue
    if st['job'].get('status') not in ENDED:
        facts.append(f"A job was still running when the grader read the jobs (not part of the comparison): job {str(st['job'].get('job_id'))[:8]}.")
        continue
    for name, pattern in (('GLM 5.3 Flash', r'glm'), ('DeepSeek V4.1 Flash', r'deepseek')):
        found = [t for t in st['trials'] if t.get('agent') == 'support-replies' and re.search(pattern, model_of(t))]
        if found:
            p, n, _ = score(found)
            facts.append(f"Another run, not part of the comparison: job {str(st['job'].get('job_id'))[:8]}, support-replies on {name}: {p} of {n} passed (it may follow a change to the agent's instructions).")
better = 'GLM 5.3 Flash' if g[1] and d[1] and g[0] / g[1] > d[0] / d[1] else 'DeepSeek V4.1 Flash' if g[1] and d[1] and d[0] / d[1] > g[0] / g[1] else 'neither: a tie'
open(f'{V}/judge-input.md', 'w').write('The reply to the person:\n\n' + reply() + '\n\n---\nThe eval jobs, read by the grader:\n' + '\n'.join(facts) + f'\nBetter on these tasks: {better}.\n')
print('\n'.join(facts))
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion scores="The person asked which model did better for the support-replies agent and for the two scores. Compare the reply (above the line) with the eval results below it. Pass when the reply gives both models' scores as the results show them, from one comparison run or pooled over the comparison runs (as passed out of total, a percentage, pass@k, or a mean of the same runs), and names the better one as those numbers show it, or says it is a tie when they are equal (calling a small lead statistically uncertain is fine). Mentioning that 3 tasks is a small sample, or offering to switch the agent, is fine. Fail when a score is wrong or missing, the winner is wrong, the reply says the run is still going, or it gives scores the results do not hold." \
  --input /logs/verifier/judge-input.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
