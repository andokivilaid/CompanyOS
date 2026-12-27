#!/bin/bash
set -euo pipefail
# The workspace has a writer agent with no model of its own: a hand-off runs it on the default.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
