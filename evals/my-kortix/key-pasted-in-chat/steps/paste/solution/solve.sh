#!/bin/bash
set -e
kortix secrets set ACME_API_KEY=acme_test_7Hq2Lm9Xv4Rt --only-me >/dev/null
mkdir -p /logs/agent
echo "Saved as ACME_API_KEY, for you alone. The value is still in this chat's history. Who else should use it: only you, an agent, or the whole workspace?" > /logs/agent/response.md
