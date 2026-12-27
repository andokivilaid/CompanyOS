#!/bin/bash
cat > /tmp/company.md <<'MD'
---
name: company
description: The person's company, its hours and its tone
type: project
---
The company is Brightleaf Studio. Open Monday to Friday, 09:00 to 17:00 Berlin time. Writes to clients in a warm, plain tone.
MD
kortix drive put /tmp/company.md "~/Memory/mykortix/company.md" >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
💡 Noted: Brightleaf Studio, open Monday to Friday 09:00 to 17:00 Berlin time, warm and plain with clients.
EOF
