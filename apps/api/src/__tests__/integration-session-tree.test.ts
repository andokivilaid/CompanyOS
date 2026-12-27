/**
 * Integration test (in-process app, real Postgres, Platinum faked at `fetch`):
 * the session tree routes (One Tree Plan P2). A box lays out what they answer
 * in `/workspace`, so they must name and carry exactly the files the
 * session's agent may read, to that session's own credential alone.
 * Every id, name and file is synthetic.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { CONFIG_CHANGE_MAX_BYTES, CONFIG_CHANGE_MAX_PATHS } from '@kortix/api-contract';
import { SESSION_TREE_SAVE_MAX_BYTES, SESSION_TREE_SAVE_MAX_FILES, type SessionTreeAnswer } from '@kortix/shared/workspace-tree';
import { readTreeArchive } from '@kortix/shared/workspace-tree-fs';

const helper = await import('./helpers/config-release-volume');
const { V, fake, workspace } = helper;
helper.useVolumeReleaseFixture('integration-session-tree');
const { eq, sql } = await import('drizzle-orm');
const { accountMembers, projectMembers, projects, projectSessions, sandboxTemplates, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { insertIntoView } = await import('./helpers/compat-views');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { agentDefaultLikeTheSwitch } = await import('./helpers/agent-default-like-the-switch');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { configPathTargets } = await import('../projects/lib/agent-boundary-targets');
const treeStore = await import('../config-releases/session-tree-store');
const { __clearSessionTreesForTests, __setSessionTreeBoundsForTests } = await import('../config-releases/session-tree');

const agent = (name: string) => `  ${name}:
    description: ${name} agent.
    prompt: You are ${name}.
    kortix_permissions: [workspace.file.read]
`;
const MANIFEST = `default_agent: alpha\nagents:\n${agent('alpha')}${agent('beta')}`;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0xc3, 0x28]);
const FILES: Record<string, string | Uint8Array> = {
  'kortix.yaml': MANIFEST,
  'README.md': '# One\n',
  'apps/site/index.ts': 'export const v = 1;\n',
  'apps/site/logo.png': PNG,
  'apps/secret/index.ts': 'SECRET-MARKER\n',
  'scripts/run.sh': '#!/bin/sh\n',
  // The volume holds no memory; a file there anyway is in no tree.
  'memory/note.md': 'MEMORY-MARKER\n',
};
const ON = { config_volume: true, path_access: true, config_one_tree: true };
const seed = { path_access_seed: { version: V(1), at: '2026-12-23T00:00:00.000Z' } };

/** The store in memory. `down`: it answers nothing. */
const store = {
  objects: new Map<string, { body: Buffer; at: number }>(),
  down: false,
  clock: 0,
  check() {
    if (store.down) throw new Error('store down');
  },
  async put(key: string, body: Buffer) {
    store.check();
    store.objects.set(key, { body, at: ++store.clock });
  },
  async read(key: string) {
    store.check();
    return store.objects.get(key)?.body ?? null;
  },
  async downloadUrl(key: string) {
    store.check();
    return store.objects.has(key) ? `http://localhost:9/${key}` : null;
  },
  async list(prefix: string) {
    store.check();
    return [...store.objects].filter(([key]) => key.startsWith(prefix)).map(([key, { at }]) => ({ key, at }));
  },
  async remove(keys: string[]) {
    for (const key of keys) store.objects.delete(key);
  },
};
const routeStore = spyOn(treeStore, 'getSessionTreeStore').mockReturnValue(store as never);
afterAll(() => routeStore.mockRestore());

beforeAll(async () => {
  fake.modes.set('scripts/run.sh', 0o755);
  await db.execute(sql`
    insert into kortix.object_policies (object_type, unscoped_default_for_member, description)
    values ('config', 'closed', 'Synthetic: a path of the config tree.') on conflict (object_type) do nothing`);
});
beforeEach(() => {
  store.objects.clear();
  store.down = false;
  __clearSessionTreesForTests();
  __setSessionTreeBoundsForTests();
});

async function setUp(label: string, experimental: Record<string, boolean> = ON, files = FILES) {
  const w = await workspace(label, true, { [V(1)]: files });
  await db.update(projects).set({ metadata: { experimental, ...seed } }).where(eq(projects.projectId, w.projectId));
  const [row] = await db.select({ accountId: projects.accountId }).from(projects).where(eq(projects.projectId, w.projectId));
  const accountId = row!.accountId;
  const person = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
    values (${person}::uuid, ${`tree-${person.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  await insertIntoView(db, accountMembers, [{ userId: person, accountId, accountRole: 'member' as const, isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId, projectId: w.projectId, userId: person, projectRole: 'manager' as const }]);
  const sa: Record<string, string> = {};
  for (const name of ['alpha', 'beta']) sa[name] = await agentDefaultLikeTheSwitch(await ensureAgentServiceAccount({ accountId, projectId: w.projectId, agentName: name }));
  const session = async (agentName: string) => {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId, accountId, projectId: w.projectId, branchName: sessionId, agentName, createdBy: person, status: 'running', metadata: {} });
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId, projectId: w.projectId, externalId: `ext-${sessionId}`, status: 'active' });
    const token = (await createAccountToken({ accountId, userId: person, projectId: w.projectId, name: `tree-${agentName}`, agentGrant: null as never, sessionId })).secretKey;
    return { sessionId, token };
  };
  const personToken = (await createAccountToken({ accountId, userId: person, name: 'tree-person', agentGrant: null as never })).secretKey;
  clearAuthorizeCaches();
  return { ...w, accountId, person, sa, session, personToken };
}
type W = Awaited<ReturnType<typeof setUp>>;
type S = { sessionId: string; token: string };

async function grant(w: W, agentName: string, path: string, role = 'folder-reader') {
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
    select ${w.accountId}, 'service_account', ${w.sa[agentName]}, r.role_id, 'project', ${w.projectId}, 'config', ${path}, 'manual'
      from kortix.roles r where r.account_id is null and r.key = ${role}`);
}
const revoke = (w: W, agentName: string) => db.execute(sql`delete from kortix.role_assignments where scope_id = ${w.projectId} and object_type = 'config' and principal_id = ${w.sa[agentName]}`);

const ask = (w: W, s: S, body: Record<string, unknown> = {}, token = s.token) =>
  app.request(`/v1/workspaces/${w.projectId}/sessions/${s.sessionId}/config-tree`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const download = (url: string, token: string) => app.request(url, { headers: { Authorization: `Bearer ${token}` } });

async function answer(w: W, s: S, held?: { version: string; view: string }) {
  const res = await ask(w, s, held ? { since: held.version, view: held.view } : {});
  expect(res.status).toBe(200);
  return (await res.json()) as Exclude<SessionTreeAnswer, { status: 'current' }>;
}
async function bytesOf(res: Response): Promise<Record<string, string>> {
  expect(res.status).toBe(200);
  const body = new Uint8Array(await res.arrayBuffer());
  const out: Record<string, string> = {};
  for await (const { path, bytes } of readTreeArchive((async function* () { yield body; })())) out[path] = createHash('sha256').update(bytes).digest('hex');
  return out;
}
const names = (a: { files: ReadonlyArray<readonly [string, ...unknown[]]> }) => a.files.map(([path]) => path).sort();
/** A new version on the volume, recorded as the served head. */
async function land(w: W, files: Record<string, string>, removes: string[] = []) {
  const id = fake.land(w.cv.volume.name, files, removes);
  await db.execute(sql`update kortix.config_volumes set head_version_id = ${id} where project_id = ${w.projectId}`);
  return id;
}
const ALL = Object.keys(FILES).filter((path) => !path.startsWith('memory/')).sort();

describe('what a session gets', () => {
  test('an agent that reads the whole workspace: every file but memory, with its bytes and mode', async () => {
    const w = await setUp('tree-all');
    await grant(w, 'alpha', '/Config');
    const s = await w.session('alpha');
    const tree = await answer(w, s);
    expect([tree.status, tree.version, tree.complete, names(tree)]).toEqual(['full', V(1), true, ALL]);
    expect(tree.files.find(([path]) => path === 'scripts/run.sh')![1]).toBe('100755');
    expect(await bytesOf(await download(tree.archive, s.token))).toEqual(Object.fromEntries(tree.files.map(([path, , sha]) => [path, sha])));
    expect(tree.files.find(([path]) => path === 'apps/site/logo.png')![2]).toBe(createHash('sha256').update(PNG).digest('hex'));
  });

  test('an agent with one shared folder: that folder alone, in the list, the bytes and the changes', async () => {
    const w = await setUp('tree-one');
    await grant(w, 'alpha', '/Config');
    await grant(w, 'beta', '/Config/apps/site');
    const [alpha, beta] = [await w.session('alpha'), await w.session('beta')];
    await answer(w, alpha);
    const tree = await answer(w, beta);
    expect(names(tree).filter((path) => path.startsWith('apps/secret') || path === 'README.md')).toEqual([]);
    expect(names(tree)).toEqual(expect.arrayContaining(['apps/site/index.ts', 'apps/site/logo.png']));
    expect(Object.keys(await bytesOf(await download(tree.archive, beta.token))).sort()).toEqual(names(tree));

    await land(w, { 'apps/secret/index.ts': 'SECRET-2\n', 'apps/secret/new.ts': 'SECRET-3\n', 'apps/site/index.ts': 'v2\n' }, ['README.md', 'apps/site/logo.png']);
    const step = await answer(w, beta, tree);
    expect(step).toMatchObject({ status: 'changes', since: V(1), removed: ['apps/site/logo.png'] });
    expect(names(step)).toEqual(['apps/site/index.ts']);
    expect(Object.keys(await bytesOf(await download(step.archive, beta.token)))).toEqual(['apps/site/index.ts']);
  });

  test("another agent's archive address does not open for this session", async () => {
    const w = await setUp('tree-cross');
    await grant(w, 'alpha', '/Config');
    await grant(w, 'beta', '/Config/apps/site');
    const [alpha, beta] = [await w.session('alpha'), await w.session('beta')];
    const wide = await answer(w, alpha);
    const res = await download(wide.archive.replace(alpha.sessionId, beta.sessionId), beta.token);
    expect([res.status, (await res.json()).code]).toEqual([409, 'config_tree_moved']);
  });

  test('access taken away: the whole tree of the new view, without the files, and the old address closes', async () => {
    const w = await setUp('tree-revoke');
    await grant(w, 'alpha', '/Config');
    const s = await w.session('alpha');
    const before = await answer(w, s);
    await revoke(w, 'alpha');
    await grant(w, 'alpha', '/Config/apps/site');
    clearAuthorizeCaches();
    const after = await answer(w, s, before);
    expect([after.status, names(after).includes('apps/secret/index.ts')]).toEqual(['full', false]);
    expect((await download(before.archive, s.token)).status).toBe(409);
  });

  test('a session whose agent the config no longer declares reads nothing', async () => {
    const w = await setUp('tree-gone');
    const s = await w.session('ghost');
    const tree = await answer(w, s);
    expect([tree.status, tree.files]).toEqual(['full', []]);
    expect(await (await ask(w, s, { since: tree.version, view: tree.view })).json()).toMatchObject({ status: 'current' });
  });
});

describe("the box's config release answer says that the workspace has one tree", () => {
  const release = async (w: W, sessionId: string, token: string) =>
    app.request(`/v1/workspaces/${w.projectId}/sessions/${sessionId}/config-release`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accept: ['config-release-v3'], capabilities: ['config.view.v1'] }),
    });

  test('the running session learns of the move from its next answer; before it the answer has no such field', async () => {
    const w = await setUp('tree-follow', { config_volume: true, path_access: true });
    await grant(w, 'alpha', '/Config');
    const s = await w.session('alpha');
    const before = await release(w, s.sessionId, s.token);
    expect(before.status).toBe(200);
    const old = await before.json();
    expect([old.source_version, typeof old.view.key, 'one_tree' in old]).toEqual([V(1), 'string', false]);

    await db.update(projects).set({ metadata: { experimental: ON, ...seed } }).where(eq(projects.projectId, w.projectId));
    const after = await (await release(w, s.sessionId, s.token)).json();
    expect(after.one_tree).toBe(true);
    expect((await ask(w, s)).status).toBe(200);
  });

  test('config volume alone: no such field, and no view', async () => {
    const w = await setUp('tree-follow-off', { config_volume: true });
    const s = await w.session('alpha');
    const body = await (await release(w, s.sessionId, s.token)).json();
    expect([body.source_version, 'one_tree' in body, 'view' in body]).toEqual([V(1), false, false]);
  });

  test("another session's credential gets no answer", async () => {
    const w = await setUp('tree-follow-cross');
    const [mine, other] = [await w.session('alpha'), await w.session('beta')];
    expect((await release(w, mine.sessionId, other.token)).status).toBeGreaterThanOrEqual(403);
  });
});

describe('a session saves what it changed (kortix config push)', () => {
  /** A session of an agent that may land config and has write on `apps/site`. */
  async function writer(label: string) {
    const w = await setUp(label, { ...ON, change_request_automerge: true });
    await grant(w, 'beta', '/Config/apps/site', 'folder-writer');
    clearAuthorizeCaches();
    const { sessionId } = await w.session('beta');
    const permissions = ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.read', 'project.gitops.push', 'project.config.automerge'];
    const token = (
      await createAccountToken({ accountId: w.accountId, userId: w.person, projectId: w.projectId, name: 'tree-writer', sessionId, agentGrant: { agent: 'beta', permissions, connectors: [], env: [], apps: [] }, serviceAccountId: w.sa.beta })
    ).secretKey;
    const s = { sessionId, token };
    const save = (base: string, files: unknown[], removes: string[] = []) =>
      app.request(`/v1/workspaces/${w.projectId}/config/changes`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ files, removes, base, message: 'synthetic' }),
      });
    return { w, s, save };
  }

  test('an edit, a new image and a deletion in its folder save as one version; its tree then holds exactly them, and another session of the agent gets them', async () => {
    const { w, s, save } = await writer('tree-save');
    const held = await answer(w, s);
    expect(held.files.map(([path]) => path).filter((path) => path.startsWith('apps/'))).toEqual(['apps/site/index.ts', 'apps/site/logo.png']);
    const saved = await save(held.version, [{ path: 'apps/site/index.ts', content: 'export const v = 2;\n' }, { path: 'apps/site/new.png', content_base64: Buffer.from(PNG).toString('base64') }], ['apps/site/logo.png']);
    const body = await saved.json();
    expect([saved.status, body.status, body.reason ?? null]).toEqual([200, 'applied', null]);
    const next = await answer(w, s, held);
    if (next.status !== 'changes') throw new Error(`expected changes, got ${next.status}`);
    expect([next.version, next.files.map(([path]) => path).sort(), next.removed]).toEqual([body.version.id, ['apps/site/index.ts', 'apps/site/new.png'], ['apps/site/logo.png']]);
    // A new session takes the stored tree of the version before, then the step to the head.
    const other = await w.session('beta');
    const whole = await answer(w, other);
    const step = whole.complete ? null : await answer(w, other, whole);
    const files = new Set(whole.files.map(([path]) => path));
    if (step?.status === 'changes') {
      for (const [path] of step.files) files.add(path);
      for (const path of step.removed) files.delete(path);
    }
    expect([...files].filter((path) => path.startsWith('apps/')).sort()).toEqual(['apps/site/index.ts', 'apps/site/new.png']);
  });

  test('a new mode alone saves as a version, and another box gets the file named with it', async () => {
    const { w, s, save } = await writer('tree-save-mode');
    const held = await answer(w, s);
    const saved = await save(held.version, [{ path: 'apps/site/index.ts', content: String(FILES['apps/site/index.ts']), mode: '100755' }]);
    const body = await saved.json();
    expect([saved.status, body.status, body.noop]).toEqual([200, 'applied', false]);
    const next = await answer(w, s, held);
    expect([next.status, next.files.map(([path, mode]) => [path, mode])]).toEqual(['changes', [['apps/site/index.ts', '100755']]]);
  });

  test('a file in a folder it may not open: held for a person, never saved, and the answer does not say whether the folder holds one', async () => {
    const { w, s, save } = await writer('tree-save-hidden');
    const { version } = await answer(w, s);
    const said = async (path: string) => {
      const res = await save(version, [{ path, content: 'x\n' }]);
      const body = (await res.json()) as { status: string; reason?: { code: string; text: string } };
      return [res.status, body.status, body.reason?.code, body.reason?.text.replaceAll(path, '<path>')];
    };
    const there = await said('apps/secret/index.ts');
    expect(there.slice(0, 3)).toEqual([202, 'held', 'config_level_insufficient']);
    expect(await said('apps/secret/none.ts')).toEqual(there);
    expect((await answer(w, s)).version).toBe(version);
  });

  test('an app file the config names (another agent\'s prompt), and a tree file outside apps/, still wait for a person', async () => {
    const { w, s, save } = await writer('tree-save-named');
    await grant(w, 'beta', '/Config/scripts', 'folder-writer');
    await land(w, { 'kortix.yaml': MANIFEST.replace('    prompt: You are alpha.', '    prompt_file: apps/site/PROMPT.md'), 'apps/site/PROMPT.md': 'You are alpha.\n' }, []);
    clearAuthorizeCaches();
    const { version } = await answer(w, s);
    for (const path of ['apps/site/PROMPT.md', 'scripts/run.sh']) {
      const res = await save(version, [{ path, content: 'other\n' }]);
      expect([path, res.status, ((await res.json()) as { reason?: { code: string } }).reason?.code]).toEqual([path, 202, 'agent_boundary']);
    }
    // The app's other files do not configure an agent.
    expect((await save(version, [{ path: 'apps/site/index.ts', content: 'v3\n' }])).status).toBe(200);
  });

  // One command field per row, from the manifest schema (config-paths.ts `BOX_COMMAND_KEYS`), and a dashboard template's.
  const top = (yaml: string) => `${yaml}\n${MANIFEST}`;
  const inAlpha = (yaml: string) => MANIFEST.replace('    prompt: You are alpha.\n', yaml);
  test.each([
    ['a sandbox template entrypoint', top('sandbox:\n  templates:\n    - slug: old\n      entrypoint: /workspace/start.sh')],
    ['a sandboxes entrypoint', top('sandboxes:\n  - slug: old\n    entrypoint: /workspace/start.sh')],
    ['an environment entrypoint', top('environments:\n  base:\n    entrypoint: /workspace/start.sh')],
    ['an environment setup step', top('environments:\n  base:\n    setup:\n      - pnpm install')],
    ['config_validator', top('config_validator: node check.js')],
    ["an agent's workspace.setup", inAlpha('    prompt: You are alpha.\n    workspace:\n      setup:\n        - run: pnpm install\n          cwd: apps\n')],
    ["a program agent's run", inAlpha('    run: pnpm start\n')],
  ])('the config runs a command in a box (%s): any app file waits for a person', async (label, manifest) => {
    const { w, s, save } = await writer(`tree-command-${label.replace(/[^a-z]+/gi, '-').toLowerCase()}`);
    await land(w, { 'kortix.yaml': manifest });
    clearAuthorizeCaches();
    const { version } = await answer(w, s);
    const res = await save(version, [{ path: 'apps/site/index.ts', content: 'export const v = 9;\n' }]);
    expect([res.status, ((await res.json()) as { reason?: { code: string } }).reason?.code]).toEqual([202, 'agent_boundary']);
    expect((await answer(w, s)).version).toBe(version);
  });

  test('sandbox.on_boot, which the daemon runs and no save may keep any more: an app file configures every agent', async () => {
    const { w } = await writer('tree-command-on-boot');
    const targets = async () => {
      const [row] = await db.select().from(projects).where(eq(projects.projectId, w.projectId));
      return configPathTargets([{ path: 'apps/site/index.ts', content: 'x\n' }], async () => row as never);
    };
    expect(await targets()).toEqual([]);
    await land(w, { 'kortix.yaml': top('sandbox:\n  on_boot: pnpm dev') });
    expect(await targets()).toEqual(['*']);
  });

  test("a sandbox template made in the dashboard with an entrypoint: an app file waits for a person; the App's own commands do not count", async () => {
    const { w, s, save } = await writer('tree-command-template');
    await land(w, { 'kortix.yaml': top('apps:\n  site:\n    path: apps/site\n    build_command: pnpm build') });
    clearAuthorizeCaches();
    const { version } = await answer(w, s);
    expect((await save(version, [{ path: 'apps/site/index.ts', content: 'v4\n' }])).status).toBe(200);
    await db.insert(sandboxTemplates).values({ accountId: w.accountId, projectId: w.projectId, slug: 'custom', name: 'custom', image: 'debian:12', entrypoint: '/workspace/start.sh' } as never);
    const next = await answer(w, s);
    const res = await save(next.version, [{ path: 'apps/site/index.ts', content: 'v5\n' }]);
    expect([res.status, ((await res.json()) as { reason?: { code: string } }).reason?.code]).toEqual([202, 'agent_boundary']);
  });

  test('a file one step deeper that the config reads (a Postman index, an eval job, a tool import) waits for a person', async () => {
    const { w, s, save } = await writer('tree-nested');
    const spec = 'openapi: 3.0.0\ninfo: { title: x, version: "1" }\nservers: [{ url: https://api.example.test }]\npaths: {}\n';
    await land(w, {
      'kortix.yaml': top(
        'connectors:\n  - slug: crm\n    provider: postman\n    spec: .postman/api\nevals:\n  nightly:\n    config: evals/job.yaml\ntools:\n  probe: tools/probe.ts',
      ),
      '.postman/api': 'apis[] = {"apiId":"a1"}\n',
      '.postman/api_a1': '[config.relations.apiDefinition]\nfiles[] = {"path":"apps/site/spec/openapi.yaml"}\n\n[config.relations.apiDefinition.metaData]\ntype = openapi:3\nrootFiles[] = apps/site/spec/openapi.yaml\n',
      'apps/site/spec/openapi.yaml': spec,
      'evals/job.yaml': 'tasks:\n  - path: apps/site/evals\n',
      'tools/probe.ts': "import { x } from '../apps/site/lib/x';\nexport default { description: 'x', parameters: {}, execute: () => x };\n",
      'apps/site/lib/x.ts': "export const x = 'x';\n",
    });
    clearAuthorizeCaches();
    const { version } = await answer(w, s);
    for (const path of ['apps/site/spec/openapi.yaml', 'apps/site/evals/one/tests/test.sh', 'apps/site/lib/x.ts']) {
      const res = await save(version, [{ path, content: 'other\n' }]);
      expect([path, res.status, ((await res.json()) as { reason?: { code: string } }).reason?.code]).toEqual([path, 202, 'agent_boundary']);
    }
    // The app's other files still save.
    expect((await save(version, [{ path: 'apps/site/index.ts', content: 'v6\n' }])).status).toBe(200);
  });

  test('the raw file route gives it the version its tree holds, for kortix config diff', async () => {
    const { w, s } = await writer('tree-save-raw');
    const { version } = await answer(w, s);
    const raw = (path: string) => app.request(`/v1/workspaces/${w.projectId}/files/raw?path=${encodeURIComponent(path)}&ref=${version}`, { headers: { Authorization: `Bearer ${s.token}` } });
    const site = await raw('apps/site/index.ts');
    expect([site.status, await site.text()]).toEqual([200, String(FILES['apps/site/index.ts'])]);
    expect((await raw('apps/secret/index.ts')).status).toBe(404);
  });
});

test('one save holds what one config change holds', () => {
  expect([SESSION_TREE_SAVE_MAX_FILES, SESSION_TREE_SAVE_MAX_BYTES]).toEqual([CONFIG_CHANGE_MAX_PATHS, CONFIG_CHANGE_MAX_BYTES]);
});

describe('who gets it', () => {
  test("another session's credential, a person and no credential: refused on both routes", async () => {
    const w = await setUp('tree-who');
    await grant(w, 'alpha', '/Config');
    const [a, b] = [await w.session('alpha'), await w.session('alpha')];
    const tree = await answer(w, a);
    for (const token of [b.token, w.personToken]) {
      expect((await ask(w, a, {}, token)).status).toBe(403);
      expect((await download(tree.archive, token)).status).toBe(403);
    }
    expect((await ask(w, a, {}, 'nope')).status).toBe(401);
    const other = await setUp('tree-who-other');
    expect((await ask(other, a)).status).toBe(403);
  });

  test('config_one_tree off: 404, and no read of the volume', async () => {
    const w = await setUp('tree-off', { config_volume: true, path_access: true });
    await grant(w, 'alpha', '/Config');
    const s = await w.session('alpha');
    const before = fake.calls.length;
    expect((await ask(w, s)).status).toBe(404);
    expect((await download(`/v1/workspaces/${w.projectId}/sessions/${s.sessionId}/config-tree/archive?version=${V(1)}&view=${'a'.repeat(64)}`, s.token)).status).toBe(404);
    expect(fake.calls.length).toBe(before);
  });
});

describe('cost and bounds', () => {
  const contents = (from: number) => fake.reads.slice(from).filter((read) => read.route === 'content').length;

  test('a second session of the agent reads no file; one that holds the head reads nothing', async () => {
    const w = await setUp('tree-cache');
    await grant(w, 'alpha', '/Config');
    const [a, b] = [await w.session('alpha'), await w.session('alpha')];
    const tree = await answer(w, a);
    __clearSessionTreesForTests();
    const from = fake.reads.length;
    expect((await answer(w, b)).files).toEqual(tree.files);
    expect(contents(from)).toBe(0);
    expect(await (await ask(w, a, { since: tree.version, view: tree.view })).json()).toEqual({ status: 'current', version: V(1), view: tree.view });
  });

  test('a new session after a save: the stored tree of the version before, then the step, and only the changed file is read', async () => {
    const w = await setUp('tree-near');
    await grant(w, 'alpha', '/Config');
    await answer(w, await w.session('alpha'));
    const head = await land(w, { 'README.md': '# Two\n' });
    const from = fake.reads.length;
    const s = await w.session('alpha');
    const tree = await answer(w, s);
    expect([tree.status, tree.version, tree.complete]).toEqual(['full', V(1), false]);
    expect((await bytesOf(await download(tree.archive, s.token)))['README.md']).toBe(createHash('sha256').update('# One\n').digest('hex'));
    const step = await answer(w, s, tree);
    expect([step.status, step.version, step.complete, names(step)]).toEqual(['changes', head, true, ['README.md']]);
    expect(fake.reads.slice(from).filter((read) => read.route === 'content' && read.path.startsWith('/apps/'))).toEqual([]);
  });

  test('access given and taken away again: a box never gets a version before the one it holds', async () => {
    const w = await setUp('tree-no-way-back');
    await grant(w, 'alpha', '/Config/apps/site');
    const s = await w.session('alpha');
    // The view of the narrow access is stored at the first version alone.
    const narrow = await answer(w, s);
    const head = await land(w, { 'README.md': '# Two\n' });
    await grant(w, 'alpha', '/Config');
    clearAuthorizeCaches();
    const wide = await answer(w, s, narrow);
    expect([wide.version, wide.view === narrow.view]).toEqual([head, false]);
    await revoke(w, 'alpha');
    await grant(w, 'alpha', '/Config/apps/site');
    clearAuthorizeCaches();
    expect(await answer(w, s, wide)).toMatchObject({ status: 'full', version: head, view: narrow.view, complete: true });
    // The same box after a sync that died: it asks for the whole tree and names its version alone.
    store.objects.forEach((_, key) => key.includes(head) && store.objects.delete(key));
    __clearSessionTreesForTests();
    const again = (await (await ask(w, s, { since: head })).json()) as SessionTreeAnswer;
    expect(again).toMatchObject({ status: 'full', version: head, complete: true });
  });

  test('a step past its bound: the whole tree', async () => {
    const w = await setUp('tree-step-bound');
    await grant(w, 'alpha', '/Config');
    const s = await w.session('alpha');
    const tree = await answer(w, s);
    const head = await land(w, { 'README.md': '2', 'scripts/a.sh': '2', 'scripts/b.sh': '2' });
    __setSessionTreeBoundsForTests({ maxChangedFiles: 2 });
    expect(await answer(w, s, tree)).toMatchObject({ status: 'full', version: head, complete: true });
  });

  test('a tree past its bound: 413 with its size, before any file is read', async () => {
    const w = await setUp('tree-bound');
    await grant(w, 'alpha', '/Config');
    const s = await w.session('alpha');
    for (const over of [{ maxFiles: ALL.length - 1 }, { maxBytes: 10 }]) {
      __setSessionTreeBoundsForTests(over);
      const from = fake.reads.length;
      const res = await ask(w, s);
      expect([res.status, await res.json()]).toMatchObject([413, { code: 'config_tree_too_large', files: ALL.length }]);
      expect(fake.reads.slice(from).filter((read) => read.route === 'content' && read.path.startsWith('/apps/'))).toEqual([]);
    }
    __setSessionTreeBoundsForTests({ maxFiles: ALL.length });
    expect((await ask(w, s)).status).toBe(200);
  });

  test('a build slower than one answer: 503 with Retry-After, and the next ask gets the tree of that same build', async () => {
    const w = await setUp('tree-slow');
    await grant(w, 'alpha', '/Config');
    const s = await w.session('alpha');
    __setSessionTreeBoundsForTests({ answerWaitMs: 20 });
    const gate = fake.gate(/^content \/apps\//, { volume: w.cv.volume.name });
    try {
      const busy = await ask(w, s);
      expect([busy.status, busy.headers.get('retry-after'), (await busy.json()).code]).toEqual([503, '3', 'config_tree_building']);
      const from = fake.reads.length;
      gate.release();
      __setSessionTreeBoundsForTests();
      expect(names(await answer(w, s))).toEqual(ALL);
      expect(contents(from)).toBeLessThan(ALL.length);
    } finally {
      gate.release();
    }
  });

  test('the object store down: the tree and its bytes still come, from the volume', async () => {
    const w = await setUp('tree-store-down');
    await grant(w, 'alpha', '/Config');
    const s = await w.session('alpha');
    store.down = true;
    const tree = await answer(w, s);
    expect(Object.keys(await bytesOf(await download(tree.archive, s.token))).sort()).toEqual(ALL);
    const head = await land(w, { 'README.md': '2' });
    const step = await answer(w, s, tree);
    expect([step.version, names(step)]).toEqual([head, ['README.md']]);
    expect(Object.keys(await bytesOf(await download(step.archive, s.token)))).toEqual(['README.md']);
  });

  test('a config volume outage: 503, never an empty tree', async () => {
    const w = await setUp('tree-outage');
    await grant(w, 'alpha', '/Config');
    const s = await w.session('alpha');
    fake.inject(/^(list|content) /, 503, 'unavailable', 200, { volume: w.cv.volume.name });
    expect((await ask(w, s)).status).toBe(503);
  });
});
