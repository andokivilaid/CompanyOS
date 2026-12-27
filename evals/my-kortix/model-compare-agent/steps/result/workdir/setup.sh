#!/bin/bash
# The person comes back once the comparison ended: wait (up to 25 minutes) until no eval job of the workspace still runs.
for i in $(seq 1 100); do
  left=$(kortix evals jobs --json 2>/dev/null | python3 -c "import json,sys
try:
    d=json.load(sys.stdin)
except ValueError:
    print(1); raise SystemExit
r=d if isinstance(d,list) else d.get('jobs',[])
print(sum(1 for j in r if j.get('status') not in ('completed','failed','cancelled','errored')) if r else 1)")
  [ "$left" = "0" ] && break
  sleep 15
done
echo "jobs still running: $left"
