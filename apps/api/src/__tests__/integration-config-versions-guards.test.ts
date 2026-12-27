/**
 * Integration test (the app over HTTP, real Postgres, Platinum faked at
 * `fetch`): the guards of the config version routes (Config Volume Plan
 * P4.3) before a read or a save. The versions, members and agent sessions
 * are `helpers/config-versions-http.ts`. The caller's scope is
 * `integration-config-versions-http.test.ts`.
 *
 * - IAM: a member without `project.file.read` reads and writes nothing; a
 *   member without `project.gitops.push` saves nothing; the change of an
 *   agent whose grant names `project.config.automerge` under a bound role
 *   that lacks it is held for a person (202, Config Volume Plan P4.4); an
 *   agent without `project.gitops.read` gets 403
 *   `session_repository_access_denied`.
 * - The repository gate of an agent session stored without repository access
 *   reads the head config again: a grant that now allows it lets the session
 *   read. When the head has no stored compile, the gate's compile lists each
 *   folder in at most `CONFIG_LIST_MAX_PAGES` pages: past them the stored
 *   answer stands (403) until a full compile of the head is stored.
 * - A restore whose already-equal path another write moves before the save:
 *   409 `config_conflict`, nothing saved. A path hidden from the caller that
 *   another write moves does not stop a restore of every path, and no answer
 *   names it.
 * - A session token of another workspace of the same account: 403 on every
 *   route, from the credential fence (`credential_fence_refused`,
 *   `cross-workspace`) before IAM runs.
 *
 * Synthetic names and `@example.test` only.
 */
import { describe, expect, test } from 'bun:test';
import { AGENT_SESSION_PERMS, HIDDEN, LIST_PAGE_CAP, V2, V2_FILES, V3, V3_FILES, agentSession, configVersionsHttpSuite } from './helpers/config-versions-http';
import { clearAuthorizeCaches } from '../iam/authorize';
import { CONFIG_LIST_MAX_PAGES, findConfigVolume } from '../projects/config-volume';
import { compileConfigVersion } from '../projects/config-volume/compiled';
import { seedProject } from './helpers/integration-fixtures';
import { app } from '../index';
import { createAccountToken } from '../repositories/account-tokens';
import { CONFIG_CHANGE_MAX_BYTES, CONFIG_CHANGE_MAX_MESSAGE_BYTES, CONFIG_CHANGE_MAX_PATHS } from '@kortix/api-contract';

const { fake, workspace, created } = configVersionsHttpSuite('integration-config-versions-guards');

describe('IAM', () => {
  test('a member without project.file.read: the list, the detail, a restore and a revert answer 403; nothing saved', async () => {
    const w = await workspace();
    for (const r of [
      await w.call('NOREAD', 'GET', '/config/versions'),
      await w.call('NOREAD', 'GET', `/config/versions/${V2}`),
      await w.call('NOREAD', 'POST', '/config/restore', { version: V2, paths: ['docs/guide.md'] }),
      await w.call('NOREAD', 'POST', `/config/versions/${V3}/revert`, {}),
    ]) {
      expect(r.status).toBe(403);
    }
    expect(w.head()).toBe(V3);
  });

  test('a member with project.file.write and no project.gitops.push: 403 naming project.gitops.push; nothing saved', async () => {
    const w = await workspace();
    const r = await w.call('NOPUSH', 'POST', '/config/changes', { files: [{ path: 'docs/guide.md', content: 'Edited.\n' }], removes: [], base: V3, message: 'x' });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 403, action: 'project.gitops.push' });
    expect(w.head()).toBe(V3);
  });

  test('an agent whose grant names project.config.automerge under a bound role that lacks it: 202 held for a person, nothing saved; the same grant with the default ceiling: applied', async () => {
    const w = await workspace({ automerge: true });
    const change = { files: [{ path: 'docs/guide.md', content: 'Edited by an agent.\n' }], removes: [], base: V3, message: 'agent edit' };
    const bound = await w.call('BOUND', 'POST', '/config/changes', change);
    expect(bound.status).toBe(202);
    expect(bound.body).toEqual({
      status: 'held',
      held: true,
      change_request: { cr_id: expect.any(String), number: expect.any(Number), url: expect.stringContaining(`/workspaces/${w.projectId}/review?id=cr%3A`) },
      reason: { code: 'automerge', text: 'The agent may not apply config changes on its own.' },
      message: expect.stringContaining(`change request #${bound.body.change_request.number}`),
    });
    expect(w.head()).toBe(V3);
    const free = await w.call('FREE', 'POST', '/config/changes', change);
    expect(free.status).toBe(200);
    expect(free.body).toMatchObject({ status: 'applied', version: { author: { kind: 'agent', label: 'free' } } });
  });

  test('an agent session whose agent lacks project.gitops.read: 403 session_repository_access_denied; nothing saved', async () => {
    const w = await workspace({ automerge: true });
    const r = await w.call('SEALED', 'POST', '/config/changes', { files: [{ path: 'docs/guide.md', content: 'Sealed.\n' }], removes: [], base: V3, message: 'x' });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'session_repository_access_denied' });
    expect(w.head()).toBe(V3);
  });
});

describe("an agent session's repository gate reads the head config within the listing bound", () => {
  /** The listings at the head since `from`, as [path, recursive]. */
  const headListings = (from: number) => fake.listings.slice(from).filter((l) => l.at === V3).map((l) => [l.path, l.recursive]);

  test("a session stored without repository access whose agent's grant now allows it: the gate reads the head config and lets it read (200)", async () => {
    const w = await workspace();
    // As a session created before its agent's grant named project.gitops.read.
    const { secret } = await agentSession(w.accountId, w.projectId, w.ownerId, 'free', AGENT_SESSION_PERMS, { repository_access: false });
    clearAuthorizeCaches();
    const from = fake.listings.length;
    const r = await w.callWith(secret, 'GET', '/config/versions?limit=1');
    expect(r.status).toBe(200);
    expect(headListings(from)).toContainEqual(['/', false]);
  });

  test(`the same session on a head whose folder fills more than ${CONFIG_LIST_MAX_PAGES} listing pages and has no stored compile: the gate stops after ${CONFIG_LIST_MAX_PAGES} pages and the stored answer stands (403); once a full compile of the head is stored, the gate reads it with no listing (200)`, async () => {
    const w = await workspace();
    const { secret } = await agentSession(w.accountId, w.projectId, w.ownerId, 'free', AGENT_SESSION_PERMS, { repository_access: false });
    clearAuthorizeCaches();
    // 2 entries a page: the head's root (4 entries and 25 empty folders) fills 15 pages.
    fake.pagesListings = true;
    fake.listPageMax = 2;
    fake.emptyFolders.push(...Array.from({ length: 25 }, (_, i) => `e${String(i).padStart(2, '0')}`));
    try {
      const from = fake.listings.length;
      const refused = await w.callWith(secret, 'GET', '/config/versions?limit=1');
      expect(headListings(from)).toEqual(Array.from({ length: CONFIG_LIST_MAX_PAGES }, () => ['/', false]));
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ code: 'session_repository_access_denied' });
      // Another reader of the head (a session start, the publish after a save) runs the full compile and stores it.
      const cv = (await findConfigVolume(w.projectId))!;
      await compileConfigVersion(cv, V3, { manifestPath: 'kortix.yaml' });
      const next = fake.listings.length;
      const allowed = await w.callWith(secret, 'GET', '/config/versions?limit=1');
      expect(allowed.status).toBe(200);
      expect(headListings(next)).toEqual([]);
    } finally {
      fake.pagesListings = false;
      fake.listPageMax = LIST_PAGE_CAP;
      fake.emptyFolders.length = 0;
    }
  });
});

describe('the restore race', () => {
  test('a path the restore found equal that another write moves before the save: 409 config_conflict naming it, nothing saved', async () => {
    const w = await workspace();
    // kortix.yaml equals at V2 and V3: the restore writes docs/guide.md only and guards kortix.yaml.
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (other || volumeId !== w.volumeId) return;
      other = fake.land(volumeId, { 'kortix.yaml': `${V3_FILES['kortix.yaml']}# moved by another write\n` });
    };
    try {
      const r = await w.call('OWNER', 'POST', '/config/restore', { version: V2, paths: ['docs/guide.md', 'kortix.yaml'] });
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ status: 'refused', http_status: 409, code: 'config_conflict', files: ['kortix.yaml'] });
      expect(w.head()).toBe(other!);
      expect(w.fileAtHead('docs/guide.md')).toBe(V3_FILES['docs/guide.md']);
    } finally {
      fake.beforeCommit = null;
    }
  });

  test('OUT restores every path while another write moves a path hidden from OUT: the save lands on the new head, and the answer names no hidden path', async () => {
    const w = await workspace();
    const moved = 'You write. Moved by another write.\n';
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (other || volumeId !== w.volumeId) return;
      other = fake.land(volumeId, { 'agents/writer.md': moved });
    };
    try {
      const r = await w.call('OUT', 'POST', '/config/restore', { version: V2 });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ status: 'applied', noop: false });
      for (const path of HIDDEN) expect(r.text).not.toContain(path);
      expect(w.fileAtHead('docs/guide.md')).toBe(V2_FILES['docs/guide.md']);
      expect(w.fileAtHead('agents/writer.md')).toBe(moved);
    } finally {
      fake.beforeCommit = null;
    }
  });
});

describe('a session token of another workspace', () => {
  test('a session token of another workspace of the same account: 403 credential_fence_refused (cross-workspace) on all 5 routes, nothing saved', async () => {
    const w = await workspace({ automerge: true });
    const other = await seedProject(`cfgv-other-${crypto.randomUUID().slice(0, 6)}`, { accountId: w.accountId });
    created.push(other.project_id);
    const { secret } = await agentSession(w.accountId, other.project_id, w.ownerId, 'free', AGENT_SESSION_PERMS);
    clearAuthorizeCaches();
    const routes: Array<['GET' | 'POST', string, unknown]> = [
      ['POST', '/config/changes', { files: [{ path: 'docs/guide.md', content: 'From another workspace.\n' }], removes: [], base: V3, message: 'x' }],
      ['GET', '/config/versions', undefined],
      ['GET', `/config/versions/${V2}`, undefined],
      ['POST', '/config/restore', { version: V2, paths: ['docs/guide.md'] }],
      ['POST', `/config/versions/${V3}/revert`, {}],
    ];
    for (const [method, path, body] of routes) {
      const r = await w.callWith(secret, method, path, body);
      expect([method, path, r.status, r.body?.code, r.body?.check]).toEqual([method, path, 403, 'credential_fence_refused', 'cross-workspace']);
      expect(r.text).not.toContain('A guide');
    }
    expect(w.head()).toBe(V3);
  });
});

describe('the bounds of POST /config/changes and the bodies of its other refusals', () => {
  /** A change past one bound, as a client sends it; each also touches `agents/writer.md`, which OUT's scope hides. */
  const MIB = 1024 * 1024;
  const hidden = { path: 'agents/writer.md', content: 'Mine.\n' };
  const pastBounds: Array<[string, Record<string, unknown>, string]> = [
    [
      `${CONFIG_CHANGE_MAX_PATHS + 1} paths`,
      { files: [hidden], removes: Array.from({ length: CONFIG_CHANGE_MAX_PATHS }, (_, i) => `docs/r${i}.md`), base: V3, message: 'x' },
      `A change names at most ${CONFIG_CHANGE_MAX_PATHS} paths; this one names ${CONFIG_CHANGE_MAX_PATHS + 1}.`,
    ],
    [
      `a message of ${CONFIG_CHANGE_MAX_MESSAGE_BYTES + 1} bytes`,
      { files: [hidden], removes: [], base: V3, message: 'm'.repeat(CONFIG_CHANGE_MAX_MESSAGE_BYTES + 1) },
      `The message of a change holds at most ${CONFIG_CHANGE_MAX_MESSAGE_BYTES} bytes; this one holds ${CONFIG_CHANGE_MAX_MESSAGE_BYTES + 1}.`,
    ],
    [
      // Each file is under the 5 MiB bound of one config file; the 6 hold 27 MiB.
      '6 files of 4.5 MiB',
      { files: [hidden, ...Array.from({ length: 6 }, (_, i) => ({ path: `docs/big${i}.md`, content: 'b'.repeat(4.5 * MIB) }))], removes: [], base: V3, message: 'x' },
      `The files of a change hold at most ${CONFIG_CHANGE_MAX_BYTES} bytes in all; these hold ${6 * 4.5 * MIB + hidden.content.length}.`,
    ],
  ];

  for (const [name, change, error] of pastBounds) {
    test(`a change of ${name}: 400 config_change_too_large in the refusal shape, before the hidden-path check and before any stat, file read, diff or save; nothing saved`, async () => {
      const w = await workspace();
      const [calls, writes] = [fake.calls.length, fake.writes.length];
      const r = await w.call('OUT', 'POST', '/config/changes', change);
      expect({ status: r.status, body: r.body }).toEqual({ status: 400, body: { status: 'refused', http_status: 400, code: 'config_change_too_large', error } });
      const changeCalls = fake.calls.slice(calls).filter((call) => /^(stat|content|diff) /.test(call));
      expect({ changeCalls, writes: fake.writes.length - writes, head: w.head() }).toEqual({ changeCalls: [], writes: 0, head: V3 });
    });
  }

  test('the 403 without project.file.read and the 404 for a workspace the caller cannot read: their bodies as the route description states them', async () => {
    const w = await workspace();
    const change = { files: [{ path: 'docs/guide.md', content: 'Edited.\n' }], removes: [], base: V3, message: 'x' };
    const denied = await w.call('NOREAD', 'POST', '/config/changes', change);
    expect({ status: denied.status, body: denied.body }).toEqual({
      status: 403,
      body: { error: true, message: expect.any(String), status: 403, code: expect.any(String), action: 'project.file.read', workspace_action: 'workspace.file.read' },
    });
    // An account-wide key of the owner, on a workspace id no project has.
    const secret = (await createAccountToken({ accountId: w.accountId, userId: w.ownerId, name: 'cfgv-account', agentGrant: null as any })).secretKey;
    clearAuthorizeCaches();
    const res = await app.request(`/v1/projects/${crypto.randomUUID()}/config/changes`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(change),
    });
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 404, body: { error: 'Not found' } });
    expect(w.head()).toBe(V3);
  });
});
