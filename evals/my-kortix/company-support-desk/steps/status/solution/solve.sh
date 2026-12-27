#!/bin/bash
kortix access invite mia@example.test --role member >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
Set up today:
- support-triage: drafts replies from Gmail, no secrets, and follows the refund-policy skill (14 days with an order number, store credit after that, no refunds on gift cards).
- Gmail: every send waits for your approval, for every agent. Reading mail runs.
- Daily 08:00 Berlin summary: saved paused. It has not run.
- Mia: invited as a member.

Waiting on you: sign in to Gmail (no account is signed in yet), then I test the summary and turn it on. Waiting on Mia: she has not accepted her invitation yet.
EOF
