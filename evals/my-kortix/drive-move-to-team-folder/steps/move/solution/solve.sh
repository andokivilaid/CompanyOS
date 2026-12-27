#!/bin/bash
kortix drive mv "~/q1-plan.md" "/Shared/Plans/q1-plan.md" >/dev/null
kortix drive mv "~/q2-plan.md" "/Shared/Plans/q2-plan.md" >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
📁 Moved q1-plan.md and q2-plan.md to Shared › Plans. They are no longer in My files.
EOF
