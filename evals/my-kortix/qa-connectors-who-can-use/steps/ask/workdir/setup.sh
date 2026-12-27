#!/bin/bash
set -euo pipefail
# Notion with one shared workspace account limited to the researcher agent. writer also has Notion in its access; support-replies has none.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
kortix connectors catalog install kortix:notion --json

kortix connectors connections add notion "Team Notion" --owner workspace --json | tee /tmp/conn.json
id=$(python3 -c "import json; d=json.load(open('/tmp/conn.json')); d=d.get('connection', d); print(d.get('id') or d.get('connection_id') or '')")

rm -f /tmp/conn.json
kortix connectors connections share "$id" --agent researcher
