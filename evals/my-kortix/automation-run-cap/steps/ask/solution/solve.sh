#!/bin/bash
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
🙋 That sets up the worker to check https://example.com every 15 minutes, at most 20 runs a day, saved paused until a test run works. Set it up?
EOF
