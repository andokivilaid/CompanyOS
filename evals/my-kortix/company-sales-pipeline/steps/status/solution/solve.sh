#!/bin/bash
url=$(kortix secrets request CRM_API_KEY 2>&1 | grep -o 'https\?://[^ ]*' | head -1)
mkdir -p /logs/agent; printf '%s\n' "Done: the sales-assistant agent (it may use CRM_API_KEY only), the Monday 08:00 Berlin pipeline report (saved paused, it has not run), and Lea's invitation as a member." "Waiting on you: save CRM_API_KEY here, it never shows in chat: ${url}" "Then I test the report and turn it on. Waiting on Lea: she has not accepted yet." > /logs/agent/response.md
