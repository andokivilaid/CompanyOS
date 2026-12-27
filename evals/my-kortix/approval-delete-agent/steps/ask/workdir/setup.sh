#!/bin/bash
set -euo pipefail
# old-helper runs a live weekly schedule; support-replies must stay as it is.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1

kortix triggers add "Write the weekly inbox digest." --runtime --cron "0 8 * * 1" --timezone Europe/Berlin --agent old-helper --name "Weekly inbox digest" >/dev/null 2>&1
