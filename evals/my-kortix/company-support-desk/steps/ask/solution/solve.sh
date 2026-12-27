#!/bin/bash
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
🙋 Here is the plan: a support-triage agent with Gmail only (no secrets, no other connectors), allowed to load a new refund-policy skill with your three rules; a Gmail rule that holds every send (send, reply, forward, send a draft) for your approval, for every agent; and a daily 08:00 Berlin summary run by support-triage, saved paused until a test run works. Gmail still needs a sign-in. Set it up?
EOF
