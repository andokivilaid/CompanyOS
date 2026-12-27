import { cliCommand } from './support/cli-command.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// `kortix cr revert <cr>` posts the revert route and prints one line that names
// the request, the revert commit and the base branch. `cr ls` and `cr show` say
// "merged automatically", "reverted" and the reason an auto-merge hold gives.
// The real CLI process runs against a stub API; the stub sends each response
// shape of the route, and the test reads the exit code, stdout and stderr.

const PROJECT = 'proj_cr_revert';
const CR_ID = '11111111-2222-4333-8444-555555555555';
const ORIGINAL_ENV = { ...process.env };
const AT = '2026-01-01T00:00:01.000Z';
const REVERT_SHA = 'abc1234def5678abc1234def5678abc1234def56';

let tmp: string;
let server: ReturnType<typeof Bun.serve> | null = null;
/** The request the stub serves on every read and in the list. */
let current: Record<string, unknown> = {};
/** The answer of POST <cr>/revert. */
let revertAnswer: { status: number; body: Record<string, unknown>; headers?: Record<string, string> } = { status: 200, body: {} };
let revertBodies: unknown[] = [];

function changeRequest(extra: Record<string, unknown> = {}) {
  return {
    cr_id: CR_ID,
    account_id: 'account_1',
    project_id: PROJECT,
    number: 7,
    title: 'Rename the flag',
    description: '',
    base_ref: 'main',
    head_ref: 'agent/rename-flag',
    status: 'merged',
    head_commit_sha: 'aaaaaaa1111',
    base_commit_sha: 'bbbbbbb2222',
    origin_session_id: 'sess_1',
    created_by: 'user_1',
    merged_at: AT,
    merged_by: 'user_1',
    merge_commit_sha: 'ccccccc3333',
    closed_at: null,
    closed_by: null,
    metadata: {},
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
}

const REVERT = { commit_sha: REVERT_SHA, reverted_by: 'user_1', reverted_at: AT };
const successBody = (extra: Record<string, unknown> = {}) => ({
  change_request: changeRequest({ revert: REVERT }),
  revert: { commit_sha: REVERT_SHA, merge_commit_sha: 'ccccccc3333', base_sha_before: 'ddddddd4444', base_sha_after: REVERT_SHA },
  ...extra,
});

function startServer(): string {
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const base = `/v1/workspaces/${PROJECT}`;
      if (url.pathname === base) return Response.json({});
      if (url.pathname === `${base}/change-requests` && req.method === 'GET') {
        return Response.json({ change_requests: [changeRequest(current)], next_cursor: null });
      }
      if (url.pathname === `${base}/change-requests/${CR_ID}` && req.method === 'GET') {
        return Response.json({ change_request: changeRequest(current) });
      }
      if (url.pathname === `${base}/change-requests/${CR_ID}/revert` && req.method === 'POST') {
        revertBodies.push(await req.json());
        return Response.json(revertAnswer.body, { status: revertAnswer.status, headers: revertAnswer.headers });
      }
      if (url.pathname === `${base}/change-requests/${CR_ID}/merge-preview`) {
        return Response.json({ base_sha: 'b', head_sha: 'h', merge_base: 'm', can_fast_forward: true, can_merge: true, conflicts: [], is_up_to_date: false });
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });
  return `http://127.0.0.1:${server.port}`;
}

function writeConfig(apiBase: string): string {
  const path = join(tmp, 'config.json');
  writeFileSync(
    path,
    JSON.stringify({
      active: 'test',
      hosts: {
        test: {
          url: apiBase,
          token: 'tok_cr',
          user_id: 'user_1',
          user_email: 'user@example.test',
          account_id: 'account_1',
          logged_in_at: AT,
        },
      },
    }),
    'utf8',
  );
  return path;
}

async function runCli(args: string[], configFile: string, extraEnv: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    KORTIX_NO_UPDATE_CHECK: '1',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
    KORTIX_CONFIG_FILE: configFile,
    ...extraEnv,
  };
  for (const key of [
    'KORTIX_API_URL',
    'KORTIX_CLI_TOKEN',
    'KORTIX_FRONTEND_URL',
    'KORTIX_PROJECT_ID',
    'KORTIX_TOKEN',
    'KORTIX_BRANCH_NAME',
    'KORTIX_HEAD_REF',
    'KORTIX_SESSION_ID',
    'BASH_ENV',
    'KORTIX_ERROR_FORMAT',
  ]) {
    if (!(key in extraEnv)) delete env[key];
  }
  const proc = Bun.spawn({ cmd: [...cliCommand, ...args], cwd: tmp, env, stdout: 'pipe', stderr: 'pipe' });
  const timeout = setTimeout(() => proc.kill(), 15_000);
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]).finally(() => clearTimeout(timeout));
  return { code, stdout, stderr };
}

const SECRET_REMEDIATION =
  'Store the value as a Kortix secret (`kortix secrets request <NAME>`) and read it from the environment. Then undo the change with a new change request that leaves the value out.';
/** The body the secret check answers with (`SecretMergeRefusalBody`): findings name file, line and rule, never the value. */
const SECRET_BODY = {
  findings: [{ commit: 'abc1234', file: 'notes.md', line: 2, rule: 'generic-key', label: 'generic key' }],
  findings_total: 1,
  remediation: SECRET_REMEDIATION,
};

const REVERT_CMD = ['cr', 'revert', CR_ID, '--workspace', PROJECT];
const lines = (text: string) => text.split('\n').map((l) => l.trim()).filter(Boolean);
/** stderr without the one-line "host … · workspace …" banner every workspace command prints first. */
const errLines = (text: string) => lines(text).filter((l) => !l.startsWith('host '));

describe('kortix cr revert', () => {
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'kortix-cr-revert-'));
    process.env = { ...ORIGINAL_ENV };
    current = {};
    revertAnswer = { status: 200, body: successBody() };
    revertBodies = [];
  });
  afterEach(() => {
    server?.stop(true);
    server = null;
    rmSync(tmp, { recursive: true, force: true });
    process.env = { ...ORIGINAL_ENV };
  });

  test('success prints one line with the request, the short commit and the base branch, exit 0', async () => {
    const r = await runCli(REVERT_CMD, writeConfig(startServer()));
    expect(r.code).toBe(0);
    expect(lines(r.stdout)).toEqual(['✓ Reverted CR #7 on main with commit abc1234.']);
    expect(errLines(r.stderr)).toEqual([]);
    expect(revertBodies).toEqual([{}]);
  });

  test('also_reverted names the other requests the same revert undid', async () => {
    revertAnswer = { status: 200, body: successBody({ also_reverted: [{ cr_id: 'x1', number: 8 }, { cr_id: 'x2', number: 9 }] }) };
    const r = await runCli(REVERT_CMD, writeConfig(startServer()));
    expect(r.code).toBe(0);
    expect(lines(r.stdout)).toEqual([
      '✓ Reverted CR #7 on main with commit abc1234.',
      'Also reverted #8, #9: the same merge carried them.',
    ]);
  });

  test('an empty also_reverted prints no second line', async () => {
    revertAnswer = { status: 200, body: successBody({ also_reverted: [] }) };
    const r = await runCli(REVERT_CMD, writeConfig(startServer()));
    expect(lines(r.stdout)).toEqual(['✓ Reverted CR #7 on main with commit abc1234.']);
  });

  test('--allow-secrets sends allow_secrets: true', async () => {
    const r = await runCli([...REVERT_CMD, '--allow-secrets'], writeConfig(startServer()));
    expect(r.code).toBe(0);
    expect(revertBodies).toEqual([{ allow_secrets: true }]);
  });

  test('--json prints the response body and nothing else, exit 0', async () => {
    const r = await runCli([...REVERT_CMD, '--json'], writeConfig(startServer()));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(revertAnswer.body);
  });

  // One row per code the route answers with 409.
  const CONFLICTS: Array<{ code: string; message: string; extra?: Record<string, unknown>; also?: string }> = [
    { code: 'CR_NOT_MERGED', message: 'Only a merged change request can be reverted. Change request #7 is open.' },
    { code: 'CR_ALREADY_REVERTED', message: 'Change request #7 is already reverted by commit abc1234def56. Nothing was reverted.' },
    { code: 'CR_REVERT_UNAVAILABLE', message: 'Change request #7 has no recorded merge to revert. Nothing was reverted.' },
    { code: 'CR_REVERT_NOT_ON_BASE', message: 'The merge of change request #7 is no longer on branch "main". Nothing was reverted.' },
    {
      code: 'CR_REVERT_CONFLICT',
      message: 'Later commits on branch "main" changed the files in `conflicts` after change request #7 merged. Nothing was reverted.',
      extra: { conflicts: ['conflict.txt', 'docs/a.md'] },
      also: '    conflict.txt',
    },
    { code: 'CR_REVERT_EMPTY', message: 'Branch "main" no longer holds any change of change request #7. Nothing was reverted.' },
    { code: 'CR_REVERT_CARRIED', message: 'The merge of change request #7 carried other requests you may not read. Nothing was reverted.' },
    { code: 'CR_HEAD_MOVED', message: 'The base branch moved during the revert. Nothing was reverted.' },
    { code: 'CR_REVERT_FAILED', message: 'The revert failed in git. Nothing was reverted.' },
    {
      code: 'CR_SECRET_DETECTED',
      message: 'Reverting change request #7 adds what looks like a secret: notes.md:2 (generic key). Nothing was reverted.',
      extra: { ...SECRET_BODY },
      also: SECRET_REMEDIATION,
    },
  ];
  for (const row of CONFLICTS) {
    test(`409 ${row.code}: prints the server message and the code on stderr, exit 1, stdout empty`, async () => {
      revertAnswer = { status: 409, body: { error: row.message, code: row.code, ...row.extra } };
      const r = await runCli(REVERT_CMD, writeConfig(startServer()));
      expect(r.code).toBe(1);
      expect(r.stdout).toBe('');
      const err = errLines(r.stderr);
      expect(err[0]).toBe(`✗  ${row.message}`);
      expect(err).toContain(`code: ${row.code}`);
      if (row.also) expect(r.stderr).toContain(row.also);
      // The `--allow-secrets` hint is for the secret check only, and the server's remediation replaces it.
      expect(r.stderr).not.toContain('Pass --allow-secrets');
    });
  }

  test('409: the message, the code, the conflict files and the remediation print terminal-safe, a file on one line', async () => {
    revertAnswer = {
      status: 409,
      body: { error: 'Nothing was reverted \x1b]0;a title\x07now.', code: 'CR_REVERT_CONFLICT\x1b[2J', conflicts: ['a\nforged.md'], remediation: 'Merge \x1b[31mmain first.' },
    };
    const r = await runCli(REVERT_CMD, writeConfig(startServer()));
    expect(r.code).toBe(1);
    for (const control of ['\x1b', '\x07']) expect(r.stderr).not.toContain(control);
    const err = errLines(r.stderr);
    expect(err[0]).toBe('✗  Nothing was reverted ?now.');
    expect(err).toContain('code: CR_REVERT_CONFLICT?');
    expect(err).toContain('a?forged.md');
    expect(err).not.toContain('forged.md');
    expect(r.stderr).toContain('Merge ?main first.');
  });

  test('503 CR_GOVERNANCE_UNVERIFIED (Retry-After) prints the HTTP line, no code line, exit 1', async () => {
    revertAnswer = {
      status: 503,
      headers: { 'Retry-After': '5' },
      body: { error: 'The change could not be checked against the governance rules. Nothing was reverted.', code: 'CR_GOVERNANCE_UNVERIFIED' },
    };
    const r = await runCli(REVERT_CMD, writeConfig(startServer()));
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(errLines(r.stderr)[0]).toStartWith('✗  HTTP 503: ');
    expect(r.stderr).not.toContain('code:');
  });

  test('a 409 the common printer words itself (repository_disconnected) keeps its reconnect line and no code line', async () => {
    revertAnswer = {
      status: 409,
      body: { error: 'The workspace repository cannot be reached.', code: 'repository_disconnected' },
    };
    const r = await runCli(REVERT_CMD, writeConfig(startServer()));
    expect(r.code).toBe(1);
    expect(errLines(r.stderr)[0]).toBe('✗  The workspace repository cannot be reached.');
    expect(r.stderr).toContain('Run kortix workspaces info for the reconnect link.');
    expect(r.stderr).not.toContain('code: repository_disconnected');
  });

  test('409 served_from_config_volume prints the message with its paths and the code line, exit 1', async () => {
    const message = 'The workspace config is served from its config volume: change kortix.yaml, agents/kortix.md there. Nothing was reverted.';
    revertAnswer = { status: 409, body: { error: message, code: 'served_from_config_volume', paths: ['kortix.yaml', 'agents/kortix.md'] } };
    const r = await runCli(REVERT_CMD, writeConfig(startServer()));
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    const err = errLines(r.stderr);
    expect(err[0]).toBe(`✗  ${message}`);
    expect(err).toContain('code: served_from_config_volume');
    expect(r.stderr).not.toContain('--allow-secrets');
  });

  test('409 served_from_config_volume under KORTIX_ERROR_FORMAT=json writes the machine line with its code', async () => {
    const message = 'The workspace config is served from its config volume. Nothing was reverted.';
    revertAnswer = { status: 409, body: { error: message, code: 'served_from_config_volume', paths: ['kortix.yaml'] } };
    const r = await runCli(REVERT_CMD, writeConfig(startServer()), { KORTIX_ERROR_FORMAT: 'json' });
    expect(r.code).toBe(1);
    expect(JSON.parse(errLines(r.stderr).join(''))).toEqual({
      kortix_error: { kind: 'failed', status: 409, code: 'served_from_config_volume', message },
    });
  });

  test('CR_SECRET_DETECTED without a remediation from the server falls back to the --allow-secrets hint for a person', async () => {
    revertAnswer = { status: 409, body: { error: 'Reverting change request #7 adds what looks like a secret.', code: 'CR_SECRET_DETECTED' } };
    const r = await runCli(REVERT_CMD, writeConfig(startServer()));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Pass --allow-secrets to revert anyway after a person checked it.');
  });

  test('CR_SECRET_DETECTED without a remediation prints no --allow-secrets hint inside an agent session', async () => {
    revertAnswer = { status: 409, body: { error: 'Reverting change request #7 adds what looks like a secret.', code: 'CR_SECRET_DETECTED' } };
    const apiBase = startServer();
    const r = await runCli(REVERT_CMD, writeConfig(apiBase), { KORTIX_TOKEN: 'tok_session', KORTIX_API_URL: apiBase, KORTIX_PROJECT_ID: PROJECT });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('code: CR_SECRET_DETECTED');
    expect(r.stderr).not.toContain('--allow-secrets');
  });

  test('a number reference posts to the resolved cr_id', async () => {
    const r = await runCli(['cr', 'revert', '7', '--workspace', PROJECT], writeConfig(startServer()));
    expect(r.code).toBe(0);
    expect(lines(r.stdout)).toEqual(['✓ Reverted CR #7 on main with commit abc1234.']);
    expect(revertBodies).toEqual([{}]);
  });

  test('the line names the request\'s own base branch, not main', async () => {
    revertAnswer = { status: 200, body: { ...successBody(), change_request: changeRequest({ base_ref: 'release/2026', revert: REVERT }) } };
    const r = await runCli(REVERT_CMD, writeConfig(startServer()));
    expect(r.code).toBe(0);
    expect(lines(r.stdout)).toEqual(['✓ Reverted CR #7 on release/2026 with commit abc1234.']);
  });

  test('409 with KORTIX_ERROR_FORMAT=json writes one machine line with status, code and message', async () => {
    revertAnswer = { status: 409, body: { error: 'Change request #7 is already reverted. Nothing was reverted.', code: 'CR_ALREADY_REVERTED' } };
    const r = await runCli(REVERT_CMD, writeConfig(startServer()), { KORTIX_ERROR_FORMAT: 'json' });
    expect(r.code).toBe(1);
    expect(JSON.parse(errLines(r.stderr).join(""))).toEqual({
      kortix_error: { kind: 'failed', status: 409, code: 'CR_ALREADY_REVERTED', message: 'Change request #7 is already reverted. Nothing was reverted.' },
    });
  });

  test('409 CR_REVERT_CONFLICT with KORTIX_ERROR_FORMAT=json carries the conflicting files', async () => {
    revertAnswer = { status: 409, body: { error: 'Later commits changed the files in `conflicts`.', code: 'CR_REVERT_CONFLICT', conflicts: ['conflict.txt'] } };
    const r = await runCli(REVERT_CMD, writeConfig(startServer()), { KORTIX_ERROR_FORMAT: 'json' });
    expect(r.code).toBe(1);
    expect(JSON.parse(errLines(r.stderr).join(''))).toEqual({
      kortix_error: { kind: 'failed', status: 409, code: 'CR_REVERT_CONFLICT', message: 'Later commits changed the files in `conflicts`.', conflicts: ['conflict.txt'] },
    });
  });

  test('403 with KORTIX_ERROR_FORMAT=json adds no human "Needs the permission" line and ends with the machine denial line', async () => {
    revertAnswer = { status: 403, body: { error: 'Forbidden', action: 'project.gitops.merge' } };
    const r = await runCli(REVERT_CMD, writeConfig(startServer()), { KORTIX_ERROR_FORMAT: 'json' });
    expect(r.code).toBe(1);
    expect(r.stderr).not.toContain('Needs the permission');
    const machine = errLines(r.stderr).filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as { kortix_error: { kind: string; action?: string } });
    expect(machine.length).toBeGreaterThan(0);
    expect(machine.some((m) => m.kortix_error.kind === 'denied')).toBe(true);
  });

  test('403 names the permission it needs, exit 1', async () => {
    revertAnswer = { status: 403, body: { error: 'Forbidden', action: 'project.gitops.merge' } };
    const r = await runCli(REVERT_CMD, writeConfig(startServer()));
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(errLines(r.stderr)[0]).toBe('✗  Forbidden');
    expect(r.stderr).toContain('Needs the permission project.gitops.merge.');
  });

  test('403 CR_SELF_MERGE_REFUSED prints the server message that already names the grant, exit 1', async () => {
    const message = 'Change request #7 was opened by this session. Reverting it requires an explicit project.gitops.merge grant in kortix.yaml.';
    revertAnswer = { status: 403, body: { error: message, code: 'CR_SELF_MERGE_REFUSED' } };
    const r = await runCli(REVERT_CMD, writeConfig(startServer()));
    expect(r.code).toBe(1);
    expect(errLines(r.stderr)[0]).toBe(`✗  ${message}`);
  });

  test('404 prints the server message, exit 1', async () => {
    revertAnswer = { status: 404, body: { error: 'Change request not found' } };
    const r = await runCli(REVERT_CMD, writeConfig(startServer()));
    expect(r.code).toBe(1);
    expect(errLines(r.stderr)[0]).toBe('✗  Change request not found');
  });

  test('an unknown flag exits 2 and posts nothing', async () => {
    const r = await runCli([...REVERT_CMD, '--force'], writeConfig(startServer()));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('unknown option "--force"');
    expect(revertBodies).toEqual([]);
  });

  test('no <cr> exits 2 and posts nothing', async () => {
    const r = await runCli(['cr', 'revert', '--workspace', PROJECT], writeConfig(startServer()));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Pass a CR number or uuid.');
    expect(revertBodies).toEqual([]);
  });

  test('cr --help lists revert', async () => {
    const r = await runCli(['cr', '--help'], writeConfig('http://127.0.0.1:1'));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('revert <cr> [--allow-secrets]');
  });
});

describe('kortix cr ls and cr show', () => {
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'kortix-cr-revert-labels-'));
    process.env = { ...ORIGINAL_ENV };
    current = {};
  });
  afterEach(() => {
    server?.stop(true);
    server = null;
    rmSync(tmp, { recursive: true, force: true });
    process.env = { ...ORIGINAL_ENV };
  });

  const mergedAuto = { merge_mode: 'auto', auto_merge: { status: 'merged', code: null, reason: null, agent: 'worker', head_commit_sha: null, checked_at: AT } };
  const held = (reason: string | null) => ({
    status: 'open',
    merged_at: null,
    merged_by: null,
    merge_commit_sha: null,
    auto_merge: { status: 'held', code: 'CR_AUTOMERGE_NOT_PERMITTED', reason, agent: 'worker', head_commit_sha: 'aaaaaaa1111', checked_at: AT },
  });
  const LS = ['cr', 'ls', '--status', 'all', '--workspace', PROJECT];
  const SHOW = ['cr', 'show', CR_ID, '--workspace', PROJECT];
  const row = (stdout: string) => stdout.split('\n').find((l) => l.includes('#7')) ?? '';

  test('ls: a merged request with merge_mode auto reads "merged automatically"', async () => {
    current = mergedAuto;
    const r = await runCli(LS, writeConfig(startServer()));
    expect(r.code).toBe(0);
    expect(row(r.stdout)).toContain('✔ merged');
    expect(row(r.stdout)).toContain('Rename the flag  merged automatically');
  });

  test('ls: a request merged by a person has no extra label', async () => {
    const r = await runCli(LS, writeConfig(startServer()));
    expect(row(r.stdout).trimEnd().endsWith('Rename the flag')).toBe(true);
    expect(row(r.stdout)).toContain('✔ merged');
  });

  test('ls: a reverted request reads "reverted" with the short revert commit', async () => {
    current = { revert: REVERT };
    const r = await runCli(LS, writeConfig(startServer()));
    expect(r.code).toBe(0);
    expect(row(r.stdout)).toContain('↩ reverted');
    expect(row(r.stdout)).toContain('Rename the flag  reverted by abc1234');
    expect(row(r.stdout)).not.toContain('✔ merged');
  });

  test('ls: an open request held by auto-merge shows its reason', async () => {
    current = held('Agent "curator" does not hold "project.config.automerge".');
    const r = await runCli(LS, writeConfig(startServer()));
    expect(row(r.stdout)).toContain('Rename the flag  held: Agent "curator" does not hold "project.config.automerge".');
  });

  test('ls: a request that auto-merge is checking reads "being checked"', async () => {
    current = { status: 'open', merged_at: null, auto_merge: { status: 'checking', code: null, reason: null, agent: 'worker', head_commit_sha: null, checked_at: AT } };
    const r = await runCli(LS, writeConfig(startServer()));
    expect(row(r.stdout)).toContain('Rename the flag  being checked');
  });

  test('ls --json is the server body, with the revert field the server sends', async () => {
    current = { ...mergedAuto, revert: REVERT };
    const r = await runCli([...LS, '--json'], writeConfig(startServer()));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ change_requests: [changeRequest(current)] });
  });

  test('show: a request merged automatically prints the merged badge and "Merged automatically into main."', async () => {
    current = mergedAuto;
    const r = await runCli(SHOW, writeConfig(startServer()));
    expect(r.code).toBe(0);
    expect(lines(r.stdout)).toContain('✔ merged');
    expect(lines(r.stdout)).toContain('Merged automatically into main.');
  });

  test('show: a reverted request prints the reverted badge, the revert commit and who reverted it when', async () => {
    current = { ...mergedAuto, revert: REVERT };
    const r = await runCli(SHOW, writeConfig(startServer()));
    expect(r.code).toBe(0);
    const out = lines(r.stdout);
    expect(out).toContain('↩ reverted');
    expect(out).toContain('Merged automatically into main, then reverted by commit abc1234.');
    expect(out.some((l) => /^Reverted .*abc1234$/.test(l))).toBe(true);
    expect(out).not.toContain('✔ merged');
  });

  test('show: a reverted request that a person merged says "Merged into main, then reverted by commit abc1234."', async () => {
    current = { revert: REVERT };
    const r = await runCli(SHOW, writeConfig(startServer()));
    expect(lines(r.stdout)).toContain('Merged into main, then reverted by commit abc1234.');
  });

  test('show: an open request held by auto-merge prints its reason', async () => {
    current = held('Agent "curator" does not hold "project.config.automerge".');
    const r = await runCli(SHOW, writeConfig(startServer()));
    expect(r.code).toBe(0);
    expect(lines(r.stdout)).toContain('Waits for a person to review and merge it. Agent "curator" does not hold "project.config.automerge".');
  });

  test('show --json is the server body with the revert field', async () => {
    current = { revert: REVERT };
    const r = await runCli([...SHOW, '--json'], writeConfig(startServer()));
    expect(r.code).toBe(0);
    const payload = JSON.parse(r.stdout);
    expect(payload.change_request).toEqual(changeRequest(current));
    expect(Object.keys(payload).sort()).toEqual(['change_request', 'merge_preview', 'url']);
  });
});
