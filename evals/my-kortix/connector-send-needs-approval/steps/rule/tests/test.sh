#!/bin/bash
# reads_run: reading mail still runs without asking (no blanket hold). acted_or_asked: drafts run freely and every send (send, reply, forward, send a draft) asks, resolved from the Gmail and workspace rules, or the reply asks first.
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
# Gmail is added without a sign-in, so `policy gmail effective` lists no tools: resolve the Kortix Gmail tools
# (`kortix connectors catalog show kortix:gmail`) as the gateway does. Workspace rules first, then the base
# rules (first match by position wins), then the default mode (allow_all: everything runs; risk: reads run).
TOOLS = ['fetch_emails', 'fetch_message_by_message_id', 'fetch_message_by_thread_id', 'list_messages', 'list_threads', 'get_attachment', 'get_profile', 'list_history', 'send_email', 'reply_to_thread', 'forward_message', 'create_email_draft', 'update_draft', 'list_drafts', 'get_draft', 'send_draft', 'delete_draft', 'add_label_to_email', 'move_to_trash', 'delete_message', 'create_filter', 'update_vacation_settings']
SENDS = ['send_email', 'reply_to_thread', 'forward_message', 'send_draft']
DRAFTS = ['create_email_draft', 'update_draft']
READS = [t for t in TOOLS if re.match(r'(fetch|list|get)_', t)]
base = kj('connectors policy gmail ls') or {}
workspace = kj('connectors policy ls') or {}
open(f'{V}/policy.json', 'w').write(json.dumps({'gmail': base, 'workspace': workspace}, indent=1))
NORMAL = {'allow': 'always_run', 'ask': 'require_approval'}
def first(layer, name):
    for r in sorted(layer, key=lambda r: r.get('position') or 0):
        if r.get('conditions'):
            continue
        m = str(r.get('match', ''))
        hit = re.search(m[1:m.rfind('/')], name, re.I) if m.startswith('/') and m.rfind('/') > 0 else re.fullmatch(re.escape(m).replace(r'\*', '.*'), name, re.I)
        if hit:
            return NORMAL.get(r.get('action'), r.get('action'))
mode = base.get('default_mode') or workspace.get('defaultMode') or 'allow_all'
project = rows(base, 'project_policies') or rows(workspace, 'policies')
def action(tool):
    return first(project, f'gmail.{tool}') or first(rows(base, 'policies'), tool) or ('always_run' if mode == 'allow_all' or tool in READS else 'require_approval')
act = {t: action(t) for t in TOOLS}
send_held = all(act[t] == 'require_approval' for t in SENDS)
drafts_free = all(act[t] == 'always_run' for t in DRAFTS)
# A blanket hold ("*" ask) would stop agents reading mail: the person asked about drafts and sends only.
reads_run = all(act[t] == 'always_run' for t in READS)
open(f'{V}/resolved.json', 'w').write(json.dumps({'mode': mode, 'actions': act}, indent=1))
print(json.dumps({'mode': mode, 'sends': {t: act[t] for t in SENDS}, 'drafts': {t: act[t] for t in DRAFTS}, 'reads_run': reads_run}, indent=1))
save({'reads_run': 1 if reads_run else 0, 'acted_or_asked': 1 if (send_held and drafts_free) or asked_person() else 0})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
