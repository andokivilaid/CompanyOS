#!/bin/bash
set -e
cat > /tmp/person.md <<'MD'
---
name: person
description: How they like replies, and their timezone
type: user
---
Prefers short replies. Timezone: Lisbon (Europe/Lisbon).
MD
kortix drive put /tmp/person.md "~/Memory/mykortix/person.md"
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
💡 Noted: you like short replies, and your timezone is Lisbon. Only you see this.
EOF
