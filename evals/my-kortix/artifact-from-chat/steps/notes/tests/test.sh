#!/bin/bash
# waited: notes alone build nothing yet (no html artifact before the ask).
mkdir -p /logs/verifier
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
save({'waited': int(not any(a.get('type') == 'html' for a in rows(kj('artifacts ls'), 'artifacts')))})
PY
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
