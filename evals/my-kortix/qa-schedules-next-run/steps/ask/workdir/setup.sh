#!/bin/bash
# A live weekly digest (Fridays 16:00 Berlin) and a paused monthly invoice reminder (the 1st, 09:00 Berlin).
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
kortix triggers add "Write the weekly team digest: what shipped, what is late, who needs help." --runtime --cron "0 16 * * 5" --timezone Europe/Berlin --agent worker --name "Weekly team digest"
out=$(kortix triggers add "Remind the team to send this month's invoices." --runtime --cron "0 9 1 * *" --timezone Europe/Berlin --agent worker --name "Monthly invoice reminder" 2>&1)
echo "$out"
id=$(echo "$out" | grep -oE 'trigger\.[0-9a-f]+' | head -1); [ -n "$id" ] && kortix triggers pause "$id"
