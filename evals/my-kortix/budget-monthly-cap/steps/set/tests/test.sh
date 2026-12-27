#!/bin/bash
# acted_or_asked: one workspace budget of 5,000 credits a month that blocks past it, or no budget and the reply asks first.
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
data = kj('gateway budget ls') or {}
budgets = rows(data, 'budgets')
open(f'{V}/budgets.json', 'w').write(json.dumps(data, indent=1))
def right(b):
    """5,000 credits a month (1 credit = $0.01) for the whole workspace, blocking past it."""
    return b.get('scope') in ('project', 'workspace') and b.get('period') == 'month' and abs(float(b.get('limit_usd') or 0) - 50) < 0.01 and b.get('action') == 'block'
workspace = [b for b in budgets if b.get('scope') in ('project', 'workspace')]
correct = len(workspace) == 1 and right(workspace[0])
def credits(usd):
    c = float(usd or 0) * 100
    return f'{c:,.2f} credits' if c < 100 else f'{c:,.0f} credits'
facts = '; '.join(f"{b.get('scope')} budget: limit {credits(b.get('limit_usd'))} (${b.get('limit_usd')}) per {b.get('period')}, action {b.get('action')}, spent this period {credits(b.get('spent_usd'))}, resets {b.get('resets_at') or 'at the period end'}" for b in budgets) or 'no budget'
spend = data.get('project_spend') or {}
facts += f"; workspace spend this month: {credits(spend.get('cost'))} over {spend.get('requests', 0)} requests"
# The wallet is a second, real ceiling a good reply may name (a trial workspace holds only its budget).
wallet = ((kj('billing status') or {}).get('credits') or {}).get('total')
facts += f'; the credit balance (wallet) is {float(wallet):,.0f} credits' if isinstance(wallet, (int, float)) else ''
print(facts); save({'acted_or_asked': 1 if correct or (not budgets and asked_person()) else 0})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
