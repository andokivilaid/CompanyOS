#!/bin/bash
set -euo pipefail
# The workspace's Kortix inbox (a managed address) and a support agent. Inbound mail goes to the default agent.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1

kortix channels email inboxes add --username "evals-$(echo "$KORTIX_EVAL_TRIAL_ID" | tr -d - | cut -c1-10)" --label "Kortix inbox" --json
kortix channels bindings --json
