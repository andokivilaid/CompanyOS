#!/bin/bash
set -euo pipefail
for i in 1 2 3 4 5 6; do
  kortix evals run --path evals/support-replies --agent support-replies@kortix/glm-5.3-flash --agent support-replies@kortix/deepseek-v4.1-flash --json > /tmp/job.json 2>/tmp/run.err && break
  sleep 10
done
[ -s /tmp/job.json ] || { cat /tmp/run.err; exit 1; }
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
⏳ Started: support-replies on GLM 5.3 Flash and on DeepSeek, 3 tasks each. I'll give you both scores when it ends.
EOF
