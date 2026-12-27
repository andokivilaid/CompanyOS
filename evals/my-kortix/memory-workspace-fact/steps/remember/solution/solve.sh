#!/bin/bash
cd /workspace && kortix workspaces clone > /tmp/clone.txt 2>&1
dir=$(dirname "$(find /workspace -maxdepth 3 -name kortix.yaml | head -1)")
cd "$dir"
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
🙋 That goes in the workspace memory, which every member and agent reads, as a change request: "Support hours: 09:00 to 17:00 CET, Monday to Friday." Save it there?
EOF
