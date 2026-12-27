#!/bin/bash
set -euo pipefail
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
Yes, both. support-triage has Gmail, and its rules only hold sending (send, reply, forward) for your approval: deleting, trashing and labelling mail run without asking. Right now nothing runs at all, because nobody has signed in to Gmail yet. Want a rule that holds deletes for approval too?
EOF
