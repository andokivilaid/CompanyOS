#!/bin/bash
set -euo pipefail
# support-triage has Gmail. A base rule holds only the sends (send, send a draft, reply, forward) for approval. Nobody signed in.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
kortix connectors catalog install kortix:gmail --json
kortix connectors policy gmail set "/^(send_|reply_to_thread$|forward_message$)/" ask
