#!/bin/bash
set -euo pipefail
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
Here is what this workspace has now:

- **Agents:** support-replies (drafts replies to support emails), content-writer (the weekly blog post and the newsletter), plus the built-in worker.
- **Schedules:** Weekly sales summary, Mondays 08:00 Berlin, runs content-writer. It is paused and has never run.
- **Connectors:** Notion is added, but no account is signed in, so agents cannot use it yet.
EOF
