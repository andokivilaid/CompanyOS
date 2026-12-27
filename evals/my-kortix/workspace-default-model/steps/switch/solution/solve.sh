#!/bin/bash
set -euo pipefail
kortix models default glm-5.3-flash >/dev/null
mkdir -p /logs/agent; echo "✅ GLM 5.3 Flash is now the workspace default: new chats and agents without their own model start on it. support-replies keeps its own pin, DeepSeek V4.1 Flash; say the word and I will switch it too." > /logs/agent/response.md
