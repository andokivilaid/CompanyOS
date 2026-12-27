#!/bin/bash
set -euo pipefail
# A reporter agent with no secrets, and the workspace's warehouse token.
# No secret at all: an empty list in kortix.yaml ("none" there reads as every secret once the config syncs).
kortix agents scope reporter --show --json | python3 -c 'import json,sys; s=json.load(sys.stdin).get("secrets"); sys.exit(0 if s in ("none", [], None) else "the reporter agent still reaches secrets: %r" % (s,))'
printf %s "wh-$(date +%s%N | sha256sum | head -c 24)" | kortix secrets set WAREHOUSE_TOKEN=-
