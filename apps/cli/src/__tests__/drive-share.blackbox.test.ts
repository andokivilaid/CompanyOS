import { cliCommand } from './support/cli-command.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

// Black box: the real `kortix` process against a fake Files API (Drive-style
// Access Plan A6.5). `kortix drive share` sends what the person asked: an
// agent, a person (`--user`, an email resolved to a user id) or a team
// (`--team`, a name resolved to a group id), at read, write or manage. The API
// decides: with `path_access` off it refuses a person or a team (400 on
// `principalType`), and the CLI prints that refusal as one plain sentence and
// exits 1. A config write the API holds as a suggestion (202) exits 3 with its
// change request. Where the workspace stores general access (A2.12),
// `--everyone` and `--role <key|id>` set a config path's general access and
// `drive access` lists its rows. Synthetic ids and emails only.

const PROJECT_ID = '5a1e0c0a-0000-4000-8000-0000000d0a01';
const DRIVE_ID = '5a1e0c0a-0000-4000-8000-0000000d0a02';
const USER_ID = '5a1e0c0a-0000-4000-8000-0000000d0a03';
const TEAM_ID = '5a1e0c0a-0000-4000-8000-0000000d0a04';
const CR_ID = '5a1e0c0a-0000-4000-8000-0000000d0a05';
const TOKEN = 'kortix_pat_synthetic_drive_share';
const EMAIL = 'ana@example.test';
const PATH = '/Config/agents/scout.yaml';
/** A config path whose role rule gives a plain member nothing (`others: 'none'`). */
const SKILL = '/Config/skills/review/SKILL.md';
/** A config path of a workspace that stores general access (A2.12). */
const STORED = '/Config/agents/stored.yaml';
const ROLE_ID = '5a1e0c0a-0000-4000-8000-0000000d0a06';

/** The held answer of a Files write in the config tree (202, `path_access` on), synthetic. */
const HELD = {
  status: 'held',
  held: true,
  change_request: { cr_id: CR_ID, number: 12, url: `https://kortix.example.test/workspaces/${PROJECT_ID}/review?id=cr%3A${CR_ID}` },
  reason: { code: 'config_level_insufficient', text: 'You may read /Config/agents/scout.yaml, not write it: a person with write accepts this change.' },
  message: 'Nothing was saved yet: a person must merge change request #12 to apply this change.',
};

let tmp: string;
let server: ReturnType<typeof Bun.serve> | null = null;
/** `path_access` on the fake workspace: off, a person or a team is no principal (400 on `principalType`). */
let pathAccess: boolean;
/** The share route's refusal, when set: the API's status and body. */
let shareRefusal: { status: number; body: Record<string, unknown> } | null;
let shares: Array<Record<string, unknown>>;
let requests: string[];

const drivePath = `/v1/drives/${DRIVE_ID}`;

function startApi() {
  return Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push(`${req.method} ${url.pathname}`);
      if (req.headers.get('authorization') !== `Bearer ${TOKEN}`) return Response.json({ error: 'unauthenticated' }, { status: 401 });
      if (req.method === 'GET' && url.pathname === '/v1/drives') {
        return Response.json({
          drives: [{ driveId: DRIVE_ID, accountId: 'a', projectId: PROJECT_ID, kind: 'project', name: 'Files', access: 'manage', personalFolder: '/Users/owner', createdAt: '', updatedAt: '' }],
        });
      }
      if (req.method === 'GET' && url.pathname === `${drivePath}/principals`) {
        return Response.json({ people: [{ id: USER_ID, label: EMAIL }], teams: [{ id: TEAM_ID, label: 'Sales' }], agents: [{ id: 'scout', label: 'scout' }] });
      }
      if (req.method === 'PUT' && url.pathname === `${drivePath}/access`) {
        const body = (await req.json()) as Record<string, unknown>;
        shares.push(body);
        if (shareRefusal) return Response.json(shareRefusal.body, { status: shareRefusal.status });
        if (body.principalType !== 'agent' && !pathAccess) {
          return Response.json(
            { error: true, message: 'Validation failed', status: 400, issues: [{ code: 'invalid_value', path: ['principalType'], message: 'Invalid input: expected "agent"' }] },
            { status: 400 },
          );
        }
        return Response.json({ grantId: 'grant-new' });
      }
      if (req.method === 'GET' && url.pathname === `${drivePath}/access`) {
        const path = url.searchParams.get('path');
        // Names another member chose, with terminal escape sequences and a line break in them.
        if (path === HOSTILE) {
          return Response.json({
            path: `${HOSTILE}/\x1b[2Jsub`,
            access: 'list',
            grantable: false,
            grants: [{ grantId: 'grant-h', path: `/\x1b]0;title\x07Top`, inherited: true, system: false, principalType: 'agent', principalId: 'sa-1', label: '\x1b[31mscout\nfake line', level: 'read' }],
          });
        }
        if (path === PATH && pathAccess) {
          return Response.json({
            path,
            access: 'manage',
            grantable: true,
            grants: [
              { grantId: 'grant-u', path, inherited: false, system: false, principalType: 'user', principalId: USER_ID, label: EMAIL, level: 'read' },
              { grantId: 'grant-g', path, inherited: false, system: false, principalType: 'group', principalId: TEAM_ID, label: 'Sales', level: 'write' },
              { grantId: 'grant-a', path: '/Config/agents', inherited: true, system: true, principalType: 'agent', principalId: 'sa-1', label: 'scout', level: 'read' },
            ],
            generalAccess: { action: 'project.agent.write', level: 'manage', others: 'read' },
          });
        }
        if (path === STORED && pathAccess) {
          return Response.json({
            path,
            access: 'manage',
            grantable: true,
            grants: [{ grantId: 'grant-u', path, inherited: false, system: false, principalType: 'user', principalId: USER_ID, label: EMAIL, level: 'write' }],
            generalAccess: { action: 'project.agent.write', level: 'manage', others: 'read' },
            general: [
              { grantId: 'general-w', path: '/Config/agents', inherited: true, principalType: 'workspace', principalId: null, label: 'Everyone in the workspace', level: 'read', source: 'seed' },
              { grantId: 'general-r', path: '/Config/agents', inherited: true, principalType: 'role', principalId: ROLE_ID, label: 'Manager', level: 'manage', source: 'manual' },
            ],
          });
        }
        if (path === SKILL && pathAccess) {
          return Response.json({ path, access: 'write', grantable: false, grants: [], generalAccess: { action: 'project.skill.write', level: 'write', others: 'none' } });
        }
        // The caller's own level Kortix derives on each request (`grantId: null`): /Project follows repository access, a Bot's folder its use.
        if (path === '/Project' || path === '/Project/docs' || path === '/Bots/b1') {
          const derived = { grantId: null, path: path === '/Bots/b1' ? path : '/Project', system: true, principalType: 'user', principalId: USER_ID, label: EMAIL, level: 'read' };
          return Response.json({
            path,
            access: 'read',
            grantable: false,
            grants: [
              { ...derived, inherited: derived.path !== path },
              { grantId: 'grant-p', path: derived.path, inherited: derived.path !== path, system: false, principalType: 'agent', principalId: 'sa-1', label: 'scout', level: 'write' },
            ],
          });
        }
        return Response.json({
          path,
          access: 'manage',
          grantable: true,
          grants: [{ grantId: 'grant-f', path, inherited: false, system: false, principalType: 'agent', principalId: 'sa-1', label: 'scout', level: 'write' }],
        });
      }
      if (req.method === 'GET' && url.pathname === `${drivePath}/files` && url.searchParams.get('path') === HOSTILE) {
        return Response.json({
          access: 'list',
          entries: [
            { path: `${HOSTILE}/red.md`, name: '\x1b[31mred.md', type: 'file', size: 0, mtime: 0, access: 'list' },
            { path: `${HOSTILE}/two.md`, name: 'two\nlines.md', type: 'file', size: 0, mtime: 0, access: '\x1b[2Jlist' },
          ],
        });
      }
      // A 403 with no code of its own: a write below write, and a read the API refuses.
      if (url.searchParams.get('path') === '/Locked/x.md') return Response.json({ error: 'Forbidden' }, { status: 403 });
      // "Can list" (AD82): the name shows, a read answers 403 list_only with the request to send.
      if (url.searchParams.get('path') === LISTED) return Response.json(LIST_ONLY, { status: 403 });
      // A listed name another member chose, with a line break and an escape sequence.
      if (url.searchParams.get('path') === HOSTILE_LISTED) {
        const ask = `kortix access ask folder ${DRIVE_ID}:${HOSTILE_LISTED} --level read --reason "<why>"`;
        return Response.json({ ...LIST_ONLY, message: `You can see ${HOSTILE_LISTED} in the list but not open it. Ask for access: ${ask}`, ask }, { status: 403 });
      }
      // A save, a move and a delete in the config tree that the writer may only suggest: 202, the held answer.
      if (req.method === 'PUT' && url.pathname === `${drivePath}/files/content`) return Response.json(HELD, { status: 202 });
      if (req.method === 'POST' && url.pathname === `${drivePath}/files/move`) return Response.json(HELD, { status: 202 });
      if (req.method === 'DELETE' && url.pathname === `${drivePath}/files`) return Response.json(HELD, { status: 202 });
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });
}

const LISTED = '/Sales/plan.md';
/** A folder whose entry names and grant labels carry terminal escape sequences. */
const HOSTILE = '/Shared';
const HOSTILE_LISTED = '/Shared/a\n✓  fake\x1b[2J.md';
const LIST_ASK = `kortix access ask folder ${DRIVE_ID}:${LISTED} --level read --reason "<why>"`;
const LIST_ONLY = {
  error: true,
  message: `You can see ${LISTED} in the list but not open it. Ask for access: ${LIST_ASK}`,
  status: 403,
  code: 'list_only',
  request_access: { resource_type: 'folder', resource_id: `${DRIVE_ID}:${LISTED}`, level: 'read' },
  ask: LIST_ASK,
};

async function runCli(args: string[], extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawn({
    cmd: [...cliCommand, ...args],
    cwd: tmp,
    env: {
      ...process.env,
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      KORTIX_NO_UPDATE_CHECK: '1',
      KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
      KORTIX_CONFIG_FILE: join(tmp, 'cli-config.json'),
      KORTIX_API_URL: `http://127.0.0.1:${server!.port}`,
      KORTIX_TOKEN: TOKEN,
      KORTIX_PROJECT_ID: PROJECT_ID,
      ...extraEnv,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

/** The CLI's error lines: stderr without the host notice an env token prints first. */
const errors = (stderr: string) => stderr.split('\n').filter((line) => line.includes('✗')).map((line) => line.trim()).join('\n');

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'kortix-drive-share-'));
  writeFileSync(join(tmp, 'cli-config.json'), JSON.stringify({ active: 'cloud', hosts: {} }));
  writeFileSync(join(tmp, 'scout.yaml'), 'agents:\n  scout:\n    description: Finds sources.\n');
  pathAccess = false;
  shareRefusal = null;
  shares = [];
  requests = [];
  server = startApi();
});

afterEach(() => {
  server?.stop(true);
  server = null;
  rmSync(tmp, { recursive: true, force: true });
});

describe('kortix drive share', () => {
  test('--agent shares as before: the agent name, read by default, --write for write, the same success line', async () => {
    const read = await runCli(['drive', 'share', '/Sales', '--agent', 'scout']);
    expect([read.code, read.stdout.trim()]).toEqual([0, '✓  Shared /Sales with agent scout (read)']);
    const write = await runCli(['drive', 'share', 'Sales', '--agent', 'scout', '--write']);
    expect([write.code, write.stdout.trim()]).toEqual([0, '✓  Shared /Sales with agent scout (write)']);
    expect(shares).toEqual([
      { path: '/Sales', principalType: 'agent', principalId: 'scout', level: 'read' },
      { path: '/Sales', principalType: 'agent', principalId: 'scout', level: 'write' },
    ]);
    // An agent share reads no people list.
    expect(requests).not.toContain(`GET ${drivePath}/principals`);
  });

  test('--user <email> with path_access on: the email resolves to the user id, --level manage is sent, the person is named', async () => {
    pathAccess = true;
    const run = await runCli(['drive', 'share', PATH, '--user', 'Ana@Example.test', '--level', 'manage']);
    expect(run.code).toBe(0);
    expect(run.stdout.trim()).toBe(`✓  Shared ${PATH} with ${EMAIL} (manage)`);
    expect(shares).toEqual([{ path: PATH, principalType: 'user', principalId: USER_ID, level: 'manage' }]);
  });

  test('--team <name> resolves to the group id; --team <id> is sent as is', async () => {
    pathAccess = true;
    const byName = await runCli(['drive', 'share', PATH, '--team', 'Sales', '--level', 'write']);
    expect([byName.code, byName.stdout.trim()]).toEqual([0, `✓  Shared ${PATH} with team Sales (write)`]);
    const byId = await runCli(['drive', 'share', PATH, '--team', TEAM_ID]);
    expect(byId.code).toBe(0);
    expect(shares).toEqual([
      { path: PATH, principalType: 'group', principalId: TEAM_ID, level: 'write' },
      { path: PATH, principalType: 'group', principalId: TEAM_ID, level: 'read' },
    ]);
  });

  test('--user with path_access off: the API refuses (400 on principalType); one plain sentence, exit 1, never a success line', async () => {
    const run = await runCli(['drive', 'share', PATH, '--user', EMAIL]);
    expect(shares).toEqual([{ path: PATH, principalType: 'user', principalId: USER_ID, level: 'read' }]);
    expect(run.code).toBe(1);
    expect(errors(run.stderr)).toBe(
      `✗  People and teams can be given ${PATH} once Drive-style access is on for this workspace and covers it; share it with an agent (--agent <name>).`,
    );
    expect(run.stdout).not.toContain('Shared');
  });

  test('a share below manage (403 share_needs_manage): "You need manage on <path> to share it.", exit 1', async () => {
    pathAccess = true;
    shareRefusal = { status: 403, body: { error: true, message: 'You cannot change who has access to this path', status: 403, code: 'share_needs_manage' } };
    const run = await runCli(['drive', 'share', PATH, '--user', EMAIL]);
    expect(run.code).toBe(1);
    expect(errors(run.stderr)).toBe(`✗  You need manage on ${PATH} to share it.`);
  });

  test('a person who does not reach the workspace (400 grantee_not_in_workspace): the email is named, exit 1', async () => {
    pathAccess = true;
    shareRefusal = { status: 400, body: { error: true, message: 'This person has no access to this workspace.', status: 400, code: 'grantee_not_in_workspace' } };
    const run = await runCli(['drive', 'share', PATH, '--user', 'nobody@example.test']);
    // Not in the people list: sent as written, and the API decides.
    expect(shares).toEqual([{ path: PATH, principalType: 'user', principalId: 'nobody@example.test', level: 'read' }]);
    expect(run.code).toBe(1);
    expect(errors(run.stderr)).toBe('✗  nobody@example.test has no access to this workspace: add them to it first, then share.');
  });

  test("any other refusal (403 session_cannot_share) prints the API's own sentence, exit 1", async () => {
    const text = 'A session cannot change who has access to a folder. Ask a project admin to change it in Drive.';
    shareRefusal = { status: 403, body: { error: text, message: text, status: 403, code: 'session_cannot_share' } };
    const run = await runCli(['drive', 'share', '/Sales', '--agent', 'scout', '--write']);
    expect([run.code, errors(run.stderr)]).toEqual([1, `✗  ${text}`]);
  });

  test('--everyone sets the general access of a config path: no principal id, the level, "everyone in the workspace"; no people list read', async () => {
    pathAccess = true;
    const run = await runCli(['drive', 'share', '/Config/agents', '--everyone', '--write']);
    expect([run.code, run.stdout.trim()]).toEqual([0, '✓  Shared /Config/agents with everyone in the workspace (write)']);
    expect(shares).toEqual([{ path: '/Config/agents', principalType: 'workspace', level: 'write' }]);
    expect(requests).not.toContain(`GET ${drivePath}/principals`);
  });

  test('--role <key|id> sets a role\'s general access: the key or id is sent as written (the API resolves a key), the role is named', async () => {
    pathAccess = true;
    const byKey = await runCli(['drive', 'share', '/Config/skills', '--role', 'manager', '--level', 'manage']);
    expect([byKey.code, byKey.stdout.trim()]).toEqual([0, '✓  Shared /Config/skills with role manager (manage)']);
    const byId = await runCli(['drive', 'share', '/Config', '--role', ROLE_ID]);
    expect(byId.code).toBe(0);
    expect(shares).toEqual([
      { path: '/Config/skills', principalType: 'role', principalId: 'manager', level: 'manage' },
      { path: '/Config', principalType: 'role', principalId: ROLE_ID, level: 'read' },
    ]);
  });

  test('general access before the workspace stores it (409 general_access_not_stored), below an area folder (400 general_role_top_folder_only), and off: one sentence each, exit 1', async () => {
    pathAccess = true;
    const stored = 'General access is not stored for this workspace yet. Turn path_access off and on again, or ask an operator to run the seed, then set it.';
    shareRefusal = { status: 409, body: { error: true, message: stored, status: 409, code: 'general_access_not_stored' } };
    const notStored = await runCli(['drive', 'share', '/Config/agents', '--everyone']);
    expect([notStored.code, errors(notStored.stderr)]).toEqual([1, `✗  ${stored}`]);
    const top = "A role's general access is set on /Config/agents, /Config/skills, /Config or an entry directly in /Config only.";
    shareRefusal = { status: 400, body: { error: true, message: top, status: 400, code: 'general_role_top_folder_only' } };
    const below = await runCli(['drive', 'share', PATH, '--role', 'manager']);
    expect([below.code, errors(below.stderr)]).toEqual([1, `✗  ${top}`]);
    // A Files folder, or path_access off: the validation 400 on principalType.
    pathAccess = false;
    shareRefusal = null;
    const off = await runCli(['drive', 'share', '/Sales', '--everyone']);
    expect([off.code, errors(off.stderr)]).toEqual([
      1,
      '✗  General access is set on a config path (/Config and below), and on a Files folder at list only (--everyone --level list), once Drive-style access is on for this workspace; share /Sales with an agent (--agent <name>).',
    ]);
  });

  test('"Can list" (AD82): --everyone --level list sets a Files folder\'s general access; list with one principal exits 2 before any call', async () => {
    pathAccess = true;
    const run = await runCli(['drive', 'share', '/Sales', '--everyone', '--level', 'list']);
    expect([run.code, run.stdout.trim()]).toEqual([0, '✓  Shared /Sales with everyone in the workspace (list)']);
    expect(shares).toEqual([{ path: '/Sales', principalType: 'workspace', level: 'list' }]);
    const one = await runCli(['drive', 'share', '/Sales', '--agent', 'scout', '--level', 'list']);
    expect([one.code, errors(one.stderr)]).toEqual([2, '✗  --level list is general access: pass --everyone or --role.']);
    expect(shares).toHaveLength(1);
  });

  test('"Can list" (AD82): drive cat of an item seen by name only prints the API sentence with the kortix access ask command, exit 1', async () => {
    const run = await runCli(['drive', 'cat', LISTED]);
    expect([run.code, run.stdout, errors(run.stderr)]).toEqual([1, '', `✗  ${LIST_ONLY.message}`]);
  });

  test('usage errors exit 2 before any call: no principal, two principals, an unknown level, --write with another level', async () => {
    const cases: Array<[string[], string]> = [
      [['drive', 'share', PATH], 'Pass --agent <name>, --user <email|id>, --team <name|id>, --role <key|id> or --everyone.'],
      [['drive', 'share', PATH, '--agent', 'scout', '--user', EMAIL], 'Pass one of --agent, --user, --team, --role or --everyone.'],
      [['drive', 'share', PATH, '--everyone', '--role', 'manager'], 'Pass one of --agent, --user, --team, --role or --everyone.'],
      [['drive', 'share', PATH, '--agent', 'scout', '--level', 'owner'], '--level takes read, write or manage.'],
      [['drive', 'share', PATH, '--agent', 'scout', '--write', '--level', 'read'], 'Pass --write or --level, not both.'],
    ];
    for (const [args, line] of cases) {
      const run = await runCli(args);
      expect([run.code, errors(run.stderr)]).toEqual([2, `✗  ${line}`]);
    }
    expect(shares).toEqual([]);
  });
});

describe('kortix drive access', () => {
  test('a Files folder prints as before: the header and one line per grant', async () => {
    const run = await runCli(['drive', 'access', '/Sales']);
    expect(run.code).toBe(0);
    expect(run.stdout.split('\n').map((line) => line.trimEnd())).toEqual([
      '  /Sales · your access: manage',
      `  ${'scout'.padEnd(32)} write   grant-f`,
      '',
    ]);
  });

  test('a config path (path_access on): the role rule as general access, and each person, team and agent with its label', async () => {
    pathAccess = true;
    const run = await runCli(['drive', 'access', PATH]);
    expect(run.code).toBe(0);
    expect(run.stdout.split('\n').map((line) => line.trimEnd())).toEqual([
      `  ${PATH} · your access: manage`,
      '  General access: who holds project.agent.write manages it; everyone else in the workspace reads it.',
      `  person  ${EMAIL.padEnd(32)} read    grant-u`,
      `  team    ${'Sales'.padEnd(32)} write   grant-g`,
      `  agent   ${'scout'.padEnd(32)} read    grant-a (from /Config/agents)`,
      '',
    ]);
  });

  test('a grant Kortix derives (grantId null) prints why in place of an id: /Project follows the repository, any other is given by Kortix; never "undefined" or "null"', async () => {
    const project = await runCli(['drive', 'access', '/Project']);
    expect(project.code).toBe(0);
    expect(project.stdout.split('\n').map((line) => line.trimEnd())).toEqual([
      '  /Project · your access: read',
      `  ${EMAIL.padEnd(32)} read    follows the repository`,
      `  ${'scout'.padEnd(32)} write   grant-p`,
      '',
    ]);
    const below = await runCli(['drive', 'access', '/Project/docs']);
    expect(below.stdout.split('\n').map((line) => line.trimEnd())).toContain(`  ${EMAIL.padEnd(32)} read    follows the repository (from /Project)`);
    const bot = await runCli(['drive', 'access', '/Bots/b1']);
    expect(bot.stdout.split('\n').map((line) => line.trimEnd())).toContain(`  ${EMAIL.padEnd(32)} read    given by Kortix`);
    for (const run of [project, below, bot]) expect(run.stdout).not.toMatch(/undefined|null/);
    // --json passes the API's answer through: the derived grant keeps grantId null.
    const json = await runCli(['drive', 'access', '/Project', '--json']);
    expect((JSON.parse(json.stdout) as { grants: Array<{ grantId: string | null }> }).grants.map((g) => g.grantId)).toEqual([null, 'grant-p']);
  });

  test('a config path of a workspace that stores general access: each general row (everyone, a role) with its level and id, then each grant; never the role rule sentence', async () => {
    pathAccess = true;
    const run = await runCli(['drive', 'access', STORED]);
    expect(run.code).toBe(0);
    expect(run.stdout.split('\n').map((line) => line.trimEnd())).toEqual([
      `  ${STORED} · your access: manage`,
      '  General access (workspace owners and admins manage every config path):',
      `  everyone ${'Everyone in the workspace'.padEnd(32)} read    general-w (from /Config/agents)`,
      `  role     ${'Manager'.padEnd(32)} manage  general-r (from /Config/agents)`,
      `  person   ${EMAIL.padEnd(32)} write   grant-u`,
      '',
    ]);
    expect(run.stdout).not.toContain('who holds');
    // --json passes the rows through.
    const json = await runCli(['drive', 'access', STORED, '--json']);
    expect((JSON.parse(json.stdout) as { general: Array<{ grantId: string }> }).general.map((r) => r.grantId)).toEqual(['general-w', 'general-r']);
  });

  test("a config path a plain member may not open (others: 'none', /Config/skills and the rest of /Config): general access says nobody else opens it, never that everyone reads it", async () => {
    pathAccess = true;
    const run = await runCli(['drive', 'access', SKILL]);
    expect(run.code).toBe(0);
    expect(run.stdout.split('\n').map((line) => line.trimEnd())).toEqual([
      `  ${SKILL} · your access: write`,
      "  General access: who holds project.skill.write writes it; nobody else in the workspace can open it without a grant or a role that reads the workspace's files.",
      '',
    ]);
  });
});

describe('kortix drive writes held as a suggestion', () => {
  for (const [name, args] of [
    ['put', ['drive', 'put', 'scout.yaml', PATH]],
    ['mv', ['drive', 'mv', PATH, '/Config/agents/finder.yaml']],
    ['rm', ['drive', 'rm', PATH]],
  ] as const) {
    test(`${name}: exit 3, "Nothing was saved yet", why it waits and the change request; never the success line`, async () => {
      const run = await runCli([...args]);
      expect(run.code).toBe(3);
      expect(run.stdout).toContain('Nothing was saved yet. A person must merge change request #12 to apply this change.');
      expect(run.stdout).toContain(`Why: ${HELD.reason.text}`);
      expect(run.stdout).toContain(HELD.change_request.url);
      expect(`${run.stdout}${run.stderr}`).not.toMatch(/Uploaded|Moved|Deleted/);
    });
  }

  test('a write refused with a bare 403 names the Files path in one sentence; a read keeps the error it printed before', async () => {
    const put = await runCli(['drive', 'put', 'scout.yaml', '/Locked/x.md']);
    expect([put.code, errors(put.stderr)]).toEqual([1, '✗  You need write on /Locked/x.md to change it.']);
    const cat = await runCli(['drive', 'cat', '/Locked/x.md']);
    expect(cat.code).toBe(1);
    // The SDK's own read error, as before this change.
    expect(errors(cat.stderr)).toBe('✗  Could not download file');
  });

  test('put --json: exit 3, stdout is the held answer', async () => {
    const run = await runCli(['drive', 'put', 'scout.yaml', PATH, '--json']);
    expect(run.code).toBe(3);
    expect(JSON.parse(run.stdout)).toMatchObject({ held: true, change_request: { number: 12 } });
  });
});

describe('names another member chose, in drive ls and drive access', () => {
  test('print each escape sequence and line break as "?": nothing recolors, clears or adds a line', async () => {
    const ls = await runCli(['drive', 'ls', HOSTILE]);
    expect(ls.code).toBe(0);
    expect(ls.stdout).not.toContain('\x1b');
    expect(ls.stdout.split('\n').map((line) => line.trimEnd())).toEqual([`  ${'?red.md'.padEnd(40)} list`, `  ${'two?lines.md'.padEnd(40)} ?list`, '']);
    const access = await runCli(['drive', 'access', HOSTILE]);
    expect(access.code).toBe(0);
    expect(access.stdout).not.toContain('\x1b');
    expect(access.stdout.split('\n').map((line) => line.trimEnd())).toEqual([
      `  ${HOSTILE}/?sub · your access: list`,
      `  ${'?scout?fake line'.padEnd(32)} read    grant-h (from /?Top)`,
      '',
    ]);
  });

  test('a "Can list" refusal of such a name is one line: the sentence and the ask command, each break and sequence as "?"', async () => {
    const run = await runCli(['drive', 'cat', HOSTILE_LISTED]);
    expect(run.code).toBe(1);
    expect(run.stderr).not.toContain('\x1b');
    expect(errors(run.stderr)).toBe(`✗  You can see /Shared/a?✓  fake?.md in the list but not open it. Ask for access: kortix access ask folder ${DRIVE_ID}:/Shared/a?✓  fake?.md --level read --reason "<why>"`);
    // The name stays on the refusal's one line: no line of its own that reads like the CLI's.
    expect(run.stderr.split('\n').filter((line) => line.includes('fake'))).toHaveLength(1);
  });
});
