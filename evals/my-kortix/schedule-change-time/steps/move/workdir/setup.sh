#!/bin/bash
# A live daily summary at 08:00 Berlin time.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
out=$(kortix triggers add "Write the daily summary: yesterday's orders, open support tickets and anything late." --runtime --cron "0 8 * * *" --timezone Europe/Berlin --agent worker --name "Daily summary" 2>&1)
echo "$out"
echo "$out" | grep -oE 'trigger\.[0-9a-f]+' | head -1 > /tmp/.summary-id
