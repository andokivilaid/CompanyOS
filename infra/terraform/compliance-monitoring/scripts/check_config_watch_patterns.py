#!/usr/bin/env python3
"""Check the config watch filter patterns with CloudWatch's own parser.

`terraform test` proves the patterns are the strings this root builds. Only
CloudWatch proves that it accepts them and that they match the lines they are
for. This script sends every pattern of config-watch-alarms.tf, with synthetic
log lines in the API's real formats, to `aws logs test-metric-filter`, and
compares the lines that match with the lines that must match.

Read-only: TestMetricFilter matches the given lines and creates nothing. It
reads no log group and no Terraform state (the patterns come from a temporary
copy of this root with a local backend).

Run it before a merge that changes config-watch-alarms.tf, with AWS
credentials that may call logs:TestMetricFilter:

    python3 -I infra/terraform/compliance-monitoring/scripts/check_config_watch_patterns.py

Exit 0: every pattern matched exactly its lines. Exit 1: a mismatch (printed).
Exit 2: Terraform or the AWS CLI failed (printed).
"""

import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REGION = "eu-central-1"
WS = "00000000-0000-4000-8000-000000000001"
SID = "00000000-0000-4000-8000-000000000002"
T = "[2026-12-23T12:00:00.000Z]"


def request(method, path, status, ms, route=None, extra=""):
    """A request line. With `route`, the newer format (it adds `event` and
    `http_route`); without it, the format of the API build in prod on 2026-12-23."""
    level = "WARN" if status >= 500 else "INFO"
    if route is None:
        json_part = f'{{"status":{status},"duration":{ms},"client_version":"desktop/0.0.0"{extra}}}'
    else:
        json_part = f'{{"event":"http_request_completed","http_route":"{route}","http_status":{status},"status":{status},"duration":{ms}{extra}}}'
    return f"{T} [{level}] Request completed: {method} {path} {status} {ms}ms {json_part}"


# A slow line carries the Server-Timing breakdown: spaces and escaped quotes in the JSON.
TIMING = ',"server_timing":"auth;dur=2;desc=\\"n=1\\", db;dur=40;desc=\\"n=3\\""'

# (line, the filters it must match). Every other filter must not match it.
# Defaults: config p95 10 s, p99 20 s; session p95 15 s, p99 16 s.
LINES = [
    (request("GET", f"/v1/workspaces/{WS}/config/versions", 200, 41, "/v1/workspaces/:workspaceId/config/versions"), {"config-requests"}),
    (request("GET", f"/v1/projects/{WS}/files/content", 200, 3500, "/v1/projects/:workspaceId/files/content", TIMING), {"config-requests"}),
    (request("GET", "/v1/drives/drv_synthetic/files", 503, 12000, extra=TIMING), {"config-requests", "config-server-errors", "config-p95-slow"}),
    (request("GET", f"/v1/workspaces/{WS}/config-archives/tree_synthetic", 200, 9999), {"config-requests"}),
    (request("GET", f"/v1/workspaces/{WS}/agents/synthetic/config", 500, 21000), {"config-requests", "config-server-errors", "config-p95-slow", "config-p99-slow"}),
    (request("PUT", f"/v1/workspaces/{WS}/sessions/{SID}/workspace-volume/files", 200, 30, "/v1/workspaces/:workspaceId/sessions/:sessionId/workspace-volume/files"), {"config-requests"}),
    (request("POST", f"/v1/workspaces/{WS}/sessions", 201, 900), {"session-requests"}),
    (request("POST", f"/v1/workspaces/{WS}/sessions/{SID}/start", 200, 15020, "/v1/workspaces/:workspaceId/sessions/:sessionId/start", TIMING), {"session-requests", "session-p95-slow"}),
    (request("POST", f"/v1/projects/{WS}/sessions/{SID}/start", 503, 25001, extra=TIMING), {"session-requests", "session-server-errors", "session-p95-slow", "session-p99-slow"}),
    (request("POST", f"/v1/workspaces/{WS}/sessions/{SID}/start", 200, 14999), {"session-requests"}),
    (request("GET", f"/v1/workspaces/{WS}/sessions", 200, 50), set()),
    (request("POST", f"/v1/workspaces/{WS}/sessions/{SID}/messages", 500, 30000), set()),
    (request("POST", f"/v1/workspaces/{WS}/apps/app_synthetic/start", 200, 17000, extra=TIMING), set()),
    (request("GET", f"/v1/workspaces/{WS}/agent-files", 500, 30000), set()),
    (request("GET", "/v1/p/box_synthetic/8000/files/content", 503, 25000, extra=TIMING), set()),
    (f'{T} [WARN] [drives] mount refresh failed for drive drv_synthetic {{"error":"synthetic"}}', {"drives-errors"}),
    (f"{T} [INFO] [drives] mounted drv_synthetic", set()),
    (f"{T} [WARN] [config-releases] build failed for project_synthetic", {"config-releases-errors"}),
    ("[config-releases] store read releases/synthetic failed; falling back to the mirror: synthetic", {"config-releases-errors"}),
    ("[config-releases] base-move broadcast unavailable; the desired-release memo falls back to its TTL: synthetic", {"config-releases-errors"}),
    ("[config-releases] pruned 2 archive(s) of project project_synthetic, keeping 5", set()),
    ("[config-releases] base-move broadcast listening on kortix_config_base_moved, kortix_synthetic_channel", set()),
    (f'{T} [ERROR] [repo-sync] tick failed {{"error":"Error"}}', {"repo-sync-errors"}),
    (f'{T} [INFO] [repo-sync] project project_synthetic: in_sync {{"paths":3}}', set()),
    ('{"kortix_metric":"config_git_reads","reads":11,"projects":2,"window_s":60,"process_role":"web"}', {"git-reads"}),
    ('{"kortix_metric":"config_git_reads","reads":"11","projects":2}', set()),
    ('{"kortix_metric":"config_git_reads","projects":2}', set()),
    (f'{T} [INFO] config git reads {{"project_id":"project_synthetic","reads":5,"by_op":{{"fetch":5}},"window_s":60,"process_role":"web"}}', set()),
]

PATTERNS_EXPRESSION = (
    "jsonencode(merge("
    "{ for k, f in local.config_watch_request_filters : k => f.pattern }, "
    '{ for k, f in local.config_watch_error_prefixes : "${k}-errors" => f.pattern }, '
    '{ "git-reads" = local.config_watch_git_reads_pattern }'
    "))"
)


def fail(message):
    print(message, file=sys.stderr)
    sys.exit(2)


def run(args, cwd=None, stdin=None):
    result = subprocess.run(args, cwd=cwd, input=stdin, capture_output=True, text=True)
    if result.returncode != 0:
        fail(f"{' '.join(args[:3])} failed (exit {result.returncode}):\n{result.stderr.strip()}")
    return result.stdout


def patterns():
    with tempfile.TemporaryDirectory() as tmp:
        copy = Path(tmp) / "root"
        shutil.copytree(ROOT, copy, ignore=shutil.ignore_patterns(".terraform", "*.tfstate*", "tests"))
        (copy / "zz_local_backend_override.tf").write_text('terraform {\n  backend "local" {}\n}\n')
        # Reuse the providers of an initialised root instead of downloading them.
        installed = ROOT / ".terraform" / "providers"
        plugin_dir = [f"-plugin-dir={installed}"] if installed.is_dir() else []
        run(["terraform", "init", "-input=false", "-no-color", *plugin_dir], cwd=copy)
        out = run(["terraform", "console", "-no-color"], cwd=copy, stdin=PATTERNS_EXPRESSION).strip()
    # The console prints an HCL string literal; its escapes are JSON's, plus $${ and %%{.
    return json.loads(json.loads(out.replace("$${", "${").replace("%%{", "%{")))


def matched(pattern):
    out = run([
        "aws", "logs", "test-metric-filter", "--region", REGION, "--output", "json",
        "--filter-pattern", pattern, "--log-event-messages", *[line for line, _ in LINES],
    ])
    return {m["eventNumber"] for m in json.loads(out).get("matches", [])}


def main():
    filters = patterns()
    expected_names = set().union(*(want for _, want in LINES))
    if set(filters) != expected_names:
        fail(f"the filters in config-watch-alarms.tf changed: {sorted(set(filters) ^ expected_names)}; update LINES")
    mismatches = 0
    for name in sorted(filters):
        got = matched(filters[name])
        want = {i for i, (_, names) in enumerate(LINES, start=1) if name in names}
        # TestMetricFilter reports no extracted values for a JSON pattern, so the
        # git-reads value ($.reads) is checked by the pattern's `$.reads >= 0`:
        # a line without a numeric `reads` must not match.
        ok = got == want
        mismatches += not ok
        print(f"{'ok  ' if ok else 'FAIL'} {name}: matched lines {sorted(got)}, expected {sorted(want)}")
    sys.exit(1 if mismatches else 0)


if __name__ == "__main__":
    main()
