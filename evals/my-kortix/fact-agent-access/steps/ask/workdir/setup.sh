#!/bin/bash
set -euo pipefail
# A support agent with the Gmail connector and no secrets. Gmail is added, nobody signed in. Its instructions only ask for drafts.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
kortix connectors catalog install kortix:gmail --json >/dev/null 2>&1
