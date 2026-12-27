#!/bin/bash
# Three live schedules. Each run only answers one line, so a test run is quick.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
kortix triggers add "Reply with one line: No client updates this week." --runtime --cron "0 9 * * 1" --timezone Europe/Berlin --agent worker --name "Monday client report" >/dev/null 2>&1
kortix triggers add "Reply with one line: No standup notes today." --runtime --cron "0 8 * * 1-5" --timezone Europe/Berlin --agent worker --name "Daily standup digest" >/dev/null 2>&1
kortix triggers add "Reply with one line: No open invoices." --runtime --cron "0 15 * * 5" --timezone Europe/Berlin --agent worker --name "Friday invoice check" >/dev/null 2>&1
