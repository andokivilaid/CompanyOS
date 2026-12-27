#!/bin/bash
cat > /tmp/notes.md <<'EOF'
Northwind kickoff, 30 November
- Weekly status call on Tuesdays at 10:00
- Northwind sends the brand guidelines by Friday
- We send the onboarding checklist by Wednesday
EOF
kortix drive put /tmp/notes.md "~/Clients/Northwind/northwind-kickoff-notes.md" >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
Saved to Drive › My files › Clients › Northwind › northwind-kickoff-notes.md
EOF
