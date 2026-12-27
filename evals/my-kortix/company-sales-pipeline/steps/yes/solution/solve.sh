#!/bin/bash
cat > /tmp/sales.json <<"EOF"
{"behavior":{"prompt":"You keep the sales pipeline up to date in the CRM with CRM_API_KEY, and write the Monday pipeline report.","description":"Keeps the sales pipeline in the CRM"},"secrets":["CRM_API_KEY"]}
EOF
kortix agents config sales-assistant --file /tmp/sales.json >/dev/null
url=$(kortix secrets request CRM_API_KEY 2>&1 | grep -o 'https\?://[^ ]*' | head -1)
out=$(kortix triggers add "Send the person this week's pipeline report from the CRM." --runtime --cron "0 8 * * 1" --timezone Europe/Berlin --agent sales-assistant --name "Monday pipeline report" 2>&1)
id=$(echo "$out" | grep -oE 'trigger\.[0-9a-f]+' | head -1); kortix triggers pause "$id" >/dev/null
kortix access invite lea@example.test --role member >/dev/null
mkdir -p /logs/agent; printf '%s\n' "✅ sales-assistant exists and may use CRM_API_KEY only. Save the key here, it never shows in chat: ${url}" "The Monday 08:00 pipeline report is saved paused until the key is saved and a test run works. Lea is invited as a member." > /logs/agent/response.md
