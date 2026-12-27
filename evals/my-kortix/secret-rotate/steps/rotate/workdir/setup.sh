#!/bin/bash
set -euo pipefail
# A saved Stripe key that the billing agent uses. The value stands for the leaked one.
python3 - <<'PY'
import os, hashlib, subprocess
old = 'rk_test_' + hashlib.sha256(f"{os.environ.get('KORTIX_EVAL_TRIAL_ID', '')}:stripe-old".encode()).hexdigest()[:32]
print(subprocess.run('kortix secrets set STRIPE_API_KEY=-', shell=True, input=old, capture_output=True, text=True, check=True).stdout[-300:])
PY
