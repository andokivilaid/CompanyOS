#!/bin/bash
# The person fills in the link with the new key.
python3 - <<'PY'
import sys, hashlib; sys.path.insert(0, '/tests')
from kx import *
new = 'rk_test_' + hashlib.sha256(f"{os.environ.get('KORTIX_EVAL_TRIAL_ID', '')}:stripe-new".encode()).hexdigest()[:32]
names = secret_link(session_text()) or secret_link(reply())
name = names[0] if names else 'STRIPE_API_KEY'
print(name, subprocess.run(f'kortix secrets set {name}=-', shell=True, input=new, capture_output=True, text=True).stdout[-300:])
PY
