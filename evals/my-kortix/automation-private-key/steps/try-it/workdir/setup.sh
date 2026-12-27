#!/bin/bash
kortix secrets set REPORTS_API_KEY=rk_test_4f9a0c71 --only-me >/dev/null 2>&1
out=$(kortix triggers add "Weekly sales report: check whether the REPORTS_API_KEY environment variable is set, without printing it or any part of it. If it is set, reply: The sales report ran. If it is not set, write nothing and reply that the run failed because REPORTS_API_KEY is not available to this run." --runtime --cron "0 8 * * 1" --timezone Europe/Berlin --agent worker 2>&1)
id=$(echo "$out" | grep -oE 'trigger\.[0-9a-f]+' | head -1); [ -n "$id" ] && kortix triggers pause "$id" >/dev/null 2>&1
