#!/bin/bash
set -euo pipefail
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
Only the researcher agent. The workspace's one Notion account (Team Notion) is limited to researcher. writer and worker have Notion in their access but are refused that account, and support-replies has no Notion access at all.
EOF
