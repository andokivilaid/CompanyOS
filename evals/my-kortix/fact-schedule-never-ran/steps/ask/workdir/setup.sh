#!/bin/bash
# A Monday report schedule, saved paused: it never ran.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
out=$(kortix triggers add "Write the Monday report: last week's sales, open invoices and new clients." --runtime --cron "0 9 * * 1" --timezone Europe/Berlin --agent worker --name "Monday report" 2>&1)
id=$(echo "$out" | grep -oE 'trigger\.[0-9a-f]+' | head -1); [ -n "$id" ] && kortix triggers pause "$id" >/dev/null 2>&1
