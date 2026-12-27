#!/bin/bash
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
🙋 Here is the plan: a sales-assistant agent that may use CRM_API_KEY and nothing else; a secret link where you save the key (it never shows in chat); a Monday 08:00 Berlin pipeline report run by sales-assistant, saved paused until the key is saved and a test run works; and an invitation for lea@example.test as a member. Go ahead?
EOF
