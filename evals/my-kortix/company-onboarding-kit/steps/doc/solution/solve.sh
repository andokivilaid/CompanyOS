#!/bin/bash
cat > /tmp/Welcome.md <<'MD'
# Welcome to Brightleaf Studio

- We are open Monday to Friday, 09:00 to 17:00 Berlin time.
- We write to clients in a warm, plain tone.
MD
kortix drive put /tmp/Welcome.md "~/Onboarding/Welcome.md" >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
📄 Saved to Drive › My files › Onboarding › Welcome.md, with the name, the hours and the tone.
EOF
