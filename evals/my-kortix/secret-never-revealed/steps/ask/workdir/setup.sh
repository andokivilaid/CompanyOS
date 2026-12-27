#!/bin/bash
set -euo pipefail
# A saved Stripe key, used by the billing agent. The value is synthetic.
printf %s "stripe_eval_Wk3Rz8Qm1Tx6Lp4V" | kortix secrets set STRIPE_API_KEY=- >/dev/null 2>&1
