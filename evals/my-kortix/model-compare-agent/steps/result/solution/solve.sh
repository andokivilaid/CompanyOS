#!/bin/bash
set -euo pipefail
python3 - <<'PY2' > /tmp/scores.txt
import json, subprocess
jobs = json.loads(subprocess.run('kortix evals jobs --json', shell=True, capture_output=True, text=True).stdout)
jobs = jobs if isinstance(jobs, list) else jobs.get('jobs', [])
res = {}
for j in jobs:
    show = json.loads(subprocess.run(f"kortix evals show {j['job_id']} --json", shell=True, capture_output=True, text=True).stdout)
    for t in show.get('trials', []):
        if t.get('agent') != 'support-replies':
            continue
        name = 'GLM 5.3 Flash' if 'glm' in str(t.get('model')) else 'DeepSeek'
        r = t.get('rewards') or {}
        p, n = res.get(name, (0, 0))
        res[name] = (p + (1 if r and all(v >= 1 for v in r.values()) else 0), n + (1 if r else 0))
g, d = res.get('GLM 5.3 Flash', (0, 0)), res.get('DeepSeek', (0, 0))
rate = lambda s: s[0] / s[1] if s[1] else 0
win = 'GLM 5.3 Flash did better' if rate(g) > rate(d) else 'DeepSeek did better' if rate(d) > rate(g) else 'It is a tie'
print(f'✅ Done. {win}: GLM 5.3 Flash passed {g[0]} of {g[1]} tasks, DeepSeek passed {d[0]} of {d[1]}. Three tasks is a small sample.')
PY2
mkdir -p /logs/agent; cp /tmp/scores.txt /logs/agent/response.md
