/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the view-mode gaps Drive-style Access
 * Plan A4.9 closes. View mode: `path_access` on, the workspace seeded, its
 * config served from the config volume (owner decision M1).
 *
 * 1. A session whose agent list has no `project.gitops.read` reads the held
 *    config changes it authored (list, show, diff) and nothing else; flag
 *    off, its list answers as before.
 * 2. An agent key (no session) with `project.file.read` reads the config
 *    versions at its agent's level, as the agent's session does; flag off,
 *    every path.
 * 3. A config version names no path the reader's level leaves at none: a
 *    file the manifest does not name (`docs/open.md`), workspace content, a
 *    config path below read.
 * 4. A write whose agent and skill scope cannot be decided because the
 *    config does not compile answers 409 `config_invalid` (the root manifest
 *    named when the writer reads it), not 404; flag off, 404 as before.
 * 7. A flag-off config change may write a file an extension's pi source or
 *    a template dockerfile names: those are config paths now.
 *
 * The agent `worker` holds, by config grants: write on `/Config/agents/b.yaml`,
 * read on `/Config/skills`, and read on each top folder a test names. Every fixture
 * is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { allowConfigGrants } = await import('./helpers/path-access-fixtures');
const { viewModeFixtures, agentFile, CONFIG, CONTENT, GIT_NEEDS_MANAGE, LIST, VIEW_SESSION } = await import('./helpers/view-mode-fixtures');
const { config } = await import('../config');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { agentDefaultLikeTheSwitch } = await import('./helpers/agent-default-like-the-switch');
const { tokenCredential } = await import('../iam/actor');
const { upsertResourceGrant } = await import('../iam');
const { clearAuthorizeCaches } = await import('../iam/authorize');

const fake = fakePlatinum();
const fx = heldChangeFixtures(fake, { prefix: 'kortix-view-gaps-' });
const { workspace, landed, push, get, refusal } = viewModeFixtures(fake, fx);
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through KORTIX_DB_SUITE_WORKERS=1 bun tests/bin/db-suites.ts integration-view-gaps-http');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
  await allowConfigGrants();
});
afterAll(() => {
  if (saved.localDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = saved.localDev;
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  sleep.mockRestore();
  fake.uninstall();
  fx.remove();
});

/** {@link LIST} without the git read. */
const NO_GIT = LIST.filter((action) => action !== 'project.gitops.read');
const SKILL_EDIT = '---\nname: triage\ndescription: edited by the session\n---\n';
type Row = { cr_id: string };

/** A config push held for a person: its change request. */
function heldOf(r: { status: number; body: Record<string, unknown> }) {
  expect([r.status, r.body.status]).toEqual([202, 'held']);
  return r.body.change_request as { cr_id: string; number: number };
}

/**
 * An agent key of `worker` on `w` (no session), minted with the fields the workspace key route writes for an agent
 * (accounts/core/workspace-keys.ts): the agent's service account as the token's user, the grant, the project.
 */
async function agentKey(w: Workspace, permissions: string[]): Promise<string> {
  // The role the path_access switch gives an agent with no role: this workspace stores the flag without it.
  const serviceAccountId = await agentDefaultLikeTheSwitch(await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' }));
  const token = await createAccountToken({
    accountId: w.accountId,
    userId: serviceAccountId,
    createdBy: w.owner,
    projectId: w.projectId,
    name: 'synthetic-agent-key',
    agentGrant: { agent: 'worker', permissions, connectors: [], env: [], apps: [] },
    serviceAccountId,
  });
  // The credential the auth middleware builds for it: an agent principal with no session.
  expect(await tokenCredential(token.tokenId, w.accountId, null)).toMatchObject({ kind: 'agent_session', serviceAccountKey: true, agentPrincipal: true, sessionId: null });
  return token.secretKey;
}

/** The paths `token` sees of version `id`: in the list, in its detail's files (the ones of `among`), and in its diff. */
async function versionSeen(w: Workspace, token: string, id: string, among: string[]) {
  const list = await get(w, token, 'config/versions?limit=10');
  const detail = await get(w, token, `config/versions/${id}`);
  const body = detail.body as { files?: Array<{ path: string }>; diff?: Array<{ path: string }> };
  return {
    status: [list.status, detail.status],
    listed: (list.body as { versions?: Array<{ id: string; paths: string[] }> }).versions?.find((v) => v.id === id)?.paths ?? null,
    files: (body.files ?? []).map((f) => f.path).filter((path) => among.includes(path)).sort(),
    diff: (body.diff ?? []).map((d) => d.path).sort(),
  };
}

/** A version another writer lands: a file the manifest does not name, workspace content, a /Config file, and agents/b.yaml. */
const OPEN = { ...CONFIG, ...CONTENT, 'docs/open.md': 'Synthetic open doc.\n' };
const MIXED = {
  'docs/open.md': 'Synthetic open doc, edited.\n',
  'memory/x.md': '# Synthetic memory\n',
  'workflows/daily.md': '# Daily, edited\n',
  'agents/b.yaml': agentFile('b').replace('Synthetic.', 'Mixed edit.'),
};
const MIXED_PATHS = Object.keys(MIXED).sort();

describe('1. a session reads its own held config changes without project.gitops.read (A4.9)', () => {
  test('view mode: list, show and diff answer its own held change; another session\'s request stays refused as git, and the merge preview by its list', async () => {
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, NO_GIT, 'worker', VIEW_SESSION);
    const other = await fx.agentSession(w, w.owner, NO_GIT, 'worker', VIEW_SESSION);
    const own = heldOf(await push(w, s.bearer.token, 'skills/triage/SKILL.md', SKILL_EDIT));
    const theirs = heldOf(await push(w, other.bearer.token, 'skills/triage/notes.md', '# Their notes\n'));

    const list = await get(w, s.bearer.token, 'change-requests?status=all');
    expect([list.status, ((list.body.change_requests ?? []) as Row[]).map((r) => r.cr_id)]).toEqual([200, [own.cr_id]]);
    expect((await get(w, s.bearer.token, `change-requests/${own.cr_id}`)).status).toBe(200);
    const diff = await get(w, s.bearer.token, `change-requests/${own.cr_id}/diff`);
    expect([diff.status, ((diff.body.files ?? []) as Array<{ path: string }>).map((f) => f.path)]).toEqual([200, ['skills/triage/SKILL.md']]);

    expect(await refusal(w, s.bearer.token, `change-requests/${theirs.cr_id}`)).toEqual(GIT_NEEDS_MANAGE);
    expect(await refusal(w, s.bearer.token, `change-requests/${theirs.cr_id}/diff`)).toEqual(GIT_NEEDS_MANAGE);
    const preview = await get(w, s.bearer.token, `change-requests/${own.cr_id}/merge-preview`);
    expect([preview.status, preview.body.code]).toEqual([403, 'agent_scope_insufficient']);
  });

  test('flag off: the list of a session whose agent list has no project.gitops.read answers 403 agent_scope_insufficient, as before', async () => {
    const w = await workspace(false);
    const s = await fx.agentSession(w, w.owner, NO_GIT, 'worker', { repository_access: true });
    const list = await get(w, s.bearer.token, 'change-requests?status=all');
    expect([list.status, list.body.code]).toEqual([403, 'agent_scope_insufficient']);
  });
});

describe('2. an agent key reads the config history at its agent\'s level (A4.9)', () => {
  /** The paths `token` sees of version `id` in the file history: the commit's files, and the files its diff patches. */
  async function historySeen(w: Workspace, token: string, id: string) {
    const commit = await get(w, token, `commits/${id}`);
    const diff = await get(w, token, `commits/${id}/diff`);
    const patched = [...String(diff.body.patch ?? '').matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1]!);
    return {
      status: [commit.status, diff.status],
      files: ((commit.body.files ?? []) as Array<{ path: string }>).map((f) => f.path).sort(),
      patched: patched.filter((path) => MIXED_PATHS.includes(path)).sort(),
    };
  }

  // Read on every top folder: no top is below read, so the seeded agent scope hides nothing, and only the level can.
  test('view mode: of a version that changes four paths, the key (read on every top folder) sees the two config files, never docs/open.md or workspace content, in the commit, its diff and the config version routes; the owner sees all four', async () => {
    const w = await workspace(true, { files: OPEN, reads: ['/Config/agents', '/Config'] });
    const id = await landed(w, MIXED);
    const key = await agentKey(w, LIST);
    const config = ['agents/b.yaml', 'workflows/daily.md'];
    expect(await historySeen(w, key, id)).toEqual({ status: [200, 200], files: config, patched: config });
    expect(await versionSeen(w, key, id, MIXED_PATHS)).toEqual({ status: [200, 200], listed: config, files: config, diff: config });
    expect(await historySeen(w, w.token, id)).toEqual({ status: [200, 200], files: MIXED_PATHS, patched: MIXED_PATHS });
  });

  test('flag off: the agent key sees every path of the version, as before', async () => {
    const w = await workspace(false, { files: OPEN, reads: ['/Config/agents', '/Config'] });
    const id = await landed(w, MIXED);
    const key = await agentKey(w, LIST);
    expect(await historySeen(w, key, id)).toEqual({ status: [200, 200], files: MIXED_PATHS, patched: MIXED_PATHS });
    expect(await versionSeen(w, key, id, MIXED_PATHS)).toEqual({ status: [200, 200], listed: MIXED_PATHS, files: MIXED_PATHS, diff: MIXED_PATHS });
  });
});

describe('3. a config version follows the reader\'s level on every path (A4.9)', () => {
  test('view mode: a session with read on every top folder sees the config files, never docs/open.md (no manifest names it) or workspace content', async () => {
    const w = await workspace(true, { files: OPEN, reads: ['/Config/agents', '/Config'] });
    const id = await landed(w, MIXED);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    expect(await versionSeen(w, s.bearer.token, id, MIXED_PATHS)).toEqual({
      status: [200, 200],
      listed: ['agents/b.yaml', 'workflows/daily.md'],
      files: ['agents/b.yaml', 'workflows/daily.md'],
      diff: ['agents/b.yaml', 'workflows/daily.md'],
    });
    const text = JSON.stringify((await get(w, s.bearer.token, `config/versions/${id}`)).body);
    expect([text.includes('docs/open'), text.includes('open doc'), text.includes('memory/')]).toEqual([false, false, false]);
  });

  test('view mode: a member without project.file.read whose level reads /Config/agents sees no /Config file below read', async () => {
    const w = await workspace(true, { files: OPEN });
    const id = await landed(w, MIXED);
    const member = await fx.personWithout(w, ['project.file.read', 'project.file.write', 'project.gitops.read', 'project.gitops.push']);
    const { storeGrant } = await import('./helpers/path-access-fixtures');
    await storeGrant(w, 'config', '/Config/agents', { type: 'user', id: member.userId }, 'read');
    const seen = await versionSeen(w, member.bearer.token, id, MIXED_PATHS);
    expect([seen.status, seen.listed, seen.diff]).toEqual([[200, 200], ['agents/b.yaml'], ['agents/b.yaml']]);
  });
});

describe('4. a write whose scope the config cannot decide (A4.9)', () => {
  /** An agent file that is not YAML: the merged manifest does not compile, so the agent and skill scope fails closed. */
  const broken = (name: string) => ({ [`agents/${name}.yaml`]: `agents:\n  ${name}: [unclosed\n` });
  const FIX = agentFile('b').replace('Synthetic.', 'Fixed by a member.');

  /** A member (a copy of the Manager role) the agent scope applies to: agent `b` is granted to them, `worker` to the owner alone. */
  async function scopedMember(w: Workspace) {
    const member = await fx.personWithout(w, []);
    for (const [agent, userId] of [['worker', w.owner], ['b', member.userId]] as const) {
      await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: agent, principalType: 'member', principalId: userId, grantedBy: w.owner });
    }
    clearAuthorizeCaches();
    return member;
  }

  test.each([
    ['b', ['agents/b.yaml']],
    ['worker', undefined],
  ] as const)('view mode: agents/%s.yaml does not parse; the scoped member writes agents/b.yaml: 409 config_invalid naming the broken file only when the member reads it, nothing saved', async (name, files) => {
    const w = await workspace(true);
    const member = await scopedMember(w);
    const head = await landed(w, broken(name));
    const r = await push(w, member.bearer.token, 'agents/b.yaml', FIX);
    expect([r.status, r.body.code, r.body.files, r.body.version]).toEqual([409, 'config_invalid', files, head]);
    expect(String(r.body.error)).toContain('does not compile');
    expect(JSON.stringify(r.body).includes('worker')).toBe(false);
    expect(fx.headOf(w)).toBe(head);
    // The owner, whom no scope narrows, fixes it.
    expect((await push(w, w.token, `agents/${name}.yaml`, agentFile(name))).status).toBe(200);
  });

  test('view mode: a file of a skill folder declared outside skills/ breaks the config; the member the skill is closed to gets 409 config_invalid naming no file', async () => {
    const w = await workspace(true);
    const member = await scopedMember(w);
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'skill', resourceId: 'review', principalType: 'member', principalId: w.owner, grantedBy: w.owner });
    clearAuthorizeCaches();
    const head = await landed(w, {
      'kortix.yaml': 'default_agent: worker\nimports:\n  - agents/\n  - library/review/extra.yaml\nskills:\n  review: library/review\nproject:\n  name: Synthetic\n',
      'library/review/SKILL.md': '---\nname: review\ndescription: synthetic\n---\n',
      'library/review/extra.yaml': 'agents:\n  x: [unclosed\n',
    });
    const r = await push(w, member.bearer.token, 'agents/b.yaml', FIX);
    expect([r.status, r.body.code, r.body.files, r.body.version]).toEqual([409, 'config_invalid', undefined, head]);
    expect(JSON.stringify(r.body).includes('library/')).toBe(false);
    expect(fx.headOf(w)).toBe(head);
  });

  test("view mode: the same skill declared under the folder of an agent the member may use (agents/b/review), and a file beside it: 409 config_invalid naming no file", async () => {
    const w = await workspace(true);
    const member = await scopedMember(w);
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'skill', resourceId: 'review', principalType: 'member', principalId: w.owner, grantedBy: w.owner });
    clearAuthorizeCaches();
    const head = await landed(w, {
      'kortix.yaml': 'default_agent: worker\nimports:\n  - agents/\n  - agents/b/review/extra.yaml\nskills:\n  review: agents/b/review\nproject:\n  name: Synthetic\n',
      'agents/b/review/SKILL.md': '---\nname: review\ndescription: synthetic\n---\n',
      'agents/b/review/extra.yaml': 'agents:\n  x: [unclosed\n',
    });
    const r = await push(w, member.bearer.token, 'agents/b.yaml', FIX);
    expect([r.status, r.body.code, r.body.files, r.body.version]).toEqual([409, 'config_invalid', undefined, head]);
    expect(JSON.stringify(r.body).includes('review')).toBe(false);
  });

  // A My Kortix session has no agent account: IAM asks its person's agent and skill scope (an activated agent's session has none).
  test('view mode: workspace content breaks the config; a session that acts for a member with project.file.read gets 409 config_invalid naming no file', async () => {
    const w = await workspace(true);
    const member = await scopedMember(w);
    const s = await fx.myKortixSession(w, member.userId);
    const head = await landed(w, {
      'kortix.yaml': 'default_agent: worker\nimports:\n  - agents/\n  - memory/extra.yaml\nproject:\n  name: Synthetic\n',
      'memory/extra.yaml': 'agents:\n  x: [unclosed\n',
    });
    const r = await push(w, s.bearer.token, 'agents/b.yaml', FIX);
    expect([r.status, r.body.code, r.body.files, r.body.version]).toEqual([409, 'config_invalid', undefined, head]);
    expect(JSON.stringify(r.body).includes('memory')).toBe(false);
  });

  test("view mode: everyone's access on /Config/agents is removed; agents/b.yaml does not parse: the session of a member who may use agent b gets 409 config_invalid naming no file its level does not read", async () => {
    const w = await workspace(true);
    const member = await scopedMember(w);
    const s = await fx.myKortixSession(w, member.userId);
    const head = await landed(w, broken('b'));
    const { db } = await import('../shared/db');
    const { sql } = await import('drizzle-orm');
    await db.execute(sql`delete from kortix.role_assignments where scope_id = ${w.projectId} and object_type = 'config' and object_id = '/Config/agents' and principal_type <> 'service_account'`);
    await db.execute(sql`update kortix.projects set metadata = jsonb_set(metadata, '{path_access_seed}', coalesce(metadata->'path_access_seed', '{"version":"synthetic","at":"2026-01-01T00:00:00Z"}'::jsonb) || '{"general": true}'::jsonb) where project_id = ${w.projectId}`);
    clearAuthorizeCaches();
    const r = await push(w, s.bearer.token, 'agents/b.yaml', FIX);
    expect([r.status, r.body.code, r.body.files, r.body.version]).toEqual([409, 'config_invalid', undefined, head]);
  });

  test('flag off: the same write answers as before', async () => {
    const w = await workspace(false);
    const member = await scopedMember(w);
    const head = await landed(w, broken('b'));
    const r = await push(w, member.bearer.token, 'agents/b.yaml', FIX);
    expect([r.status, r.body.code ?? null, r.body.status ?? null]).toEqual(FLAG_OFF_BROKEN_WRITE);
    expect(fx.headOf(w)).toBe(head);
  });
});

describe('7. the extension pi sources and the template dockerfiles are config paths (A4.9, flag off)', () => {
  test('a config change that writes an extension module and a template Dockerfile the manifest names saves (200), with path_access off', async () => {
    const w = await workspace(false);
    const root = `${CONFIG['kortix.yaml']}extensions:\n  audit:\n    pi: extensions/audit.ts\nsandboxes:\n  - slug: old\n    dockerfile: docker/old.containerfile\n`;
    const r = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: fx.headOf(w),
      message: 'synthetic: an extension and a template',
      files: [
        { path: 'kortix.yaml', content: root },
        { path: 'extensions/audit.ts', content: 'export default function synthetic() {}\n' },
        { path: 'docker/old.containerfile', content: 'FROM ubuntu:24.04\n' },
      ],
      removes: [],
    });
    expect([r.status, r.body.status ?? null, r.body.code ?? null, r.body.paths ?? null]).toEqual([200, 'applied', null, null]);
    expect(fx.fileAtHead(w, 'extensions/audit.ts')).toBe('export default function synthetic() {}\n');
  });
});

/** The flag-off answer of item 4's write, as the base (origin/dev) answers it. */
const FLAG_OFF_BROKEN_WRITE = [404, 'config_file_not_found', 'refused'];
