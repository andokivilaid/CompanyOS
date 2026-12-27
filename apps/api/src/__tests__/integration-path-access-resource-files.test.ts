/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * one file per resource (decision AD91), with `path_access`.
 *
 * - The operator's switch of `path_access` to on moves each connector into
 *   `connectors/<slug>/connector.yaml` and each trigger into
 *   `triggers/<slug>.yaml`, in the one version that moves the agents. The
 *   root keeps its root keys and `imports:`. The compiled config is the same.
 * - While on, a save that declares a connector in `kortix.yaml` answers 422
 *   `config_resource_file_invalid` with `belongs_in`; in its own file it
 *   saves. A connector, trigger or App the API creates lands in its own file.
 *   With the flag off, the same requests write `kortix.yaml`, as before.
 * - The re-split of a workspace switched before AD91 (`resplitResourceFiles`,
 *   the operator's `path-access-seed.ts --resplit`): a dry run saves nothing;
 *   apply moves the entries in one version and copies a person's read on
 *   `kortix.yaml` to the new files' folders, so they still read them; a
 *   second run changes nothing.
 *
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { browserSession } = await import('./helpers/browser-session');
const { allowConfigGrants, personWithId, storeGrant } = await import('./helpers/path-access-fixtures');
const { and, eq } = await import('drizzle-orm');
const { parseManifestText } = await import('@kortix/manifest-schema');
const { configVersionPaths, platformUserRoles, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { app } = await import('../index');
const { agentConfigEtag, resolveCompiledAgentConfigForSession } = await import('../projects/lib/compile-agent-config');
const { resplitResourceFiles } = await import('../projects/agent-split');
const { listConfigRows, setConfigGrant, withConfigGrantLock } = await import('../iam/path-access');
const { ensureProjectDrive } = await import('../drives/service');
const { upsertResourceGrant } = await import('../iam');
const { clearAuthorizeCaches } = await import('../iam/authorize');

const fake = fakePlatinum();
const { workspace, remove } = writeRefusalFixtures(fake, { prefix: 'kortix-path-access-resources-' });
const OPERATOR = crypto.randomUUID();
const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
let operator: Awaited<ReturnType<typeof browserSession>>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-path-access-resource-files');
  fake.install();
  // The switch copies the files that are no config to `/Project`.
  fake.opensDrives = true;
  fake.storesDriveWrites = true;
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  await allowConfigGrants();
  await db.insert(platformUserRoles).values({ accountId: OPERATOR, role: 'admin' });
  operator = await browserSession(OPERATOR);
});
afterAll(async () => {
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  await operator?.dispose();
  fake.uninstall();
  remove();
});

/** A config already split for agents (as a switch before AD91 left it), with a connector and two triggers in the root. */
const AGENTS_SPLIT: Record<string, string> = {
  'kortix.yaml': `# Synthetic resource fixture.
default_agent: worker
imports:
  - agents/
connectors:
  - slug: side-conn
    provider: mcp
    url: http://127.0.0.1:9/mcp
triggers:
  - slug: side-cron
    type: cron
    cron: "0 9 * * *"
    prompt: synthetic
  - slug: side-later
    type: cron
    cron: "0 18 * * *"
    prompt: synthetic later
`,
  'agents/worker.yaml': 'agents:\n  worker:\n    description: The sessions agent.\n    connectors: [side-conn]\n    tools: "*"\n',
};

const ROOT_AFTER = `# Synthetic resource fixture.
default_agent: worker
imports:
  - agents/
  - connectors/side-conn/connector.yaml
  - triggers/
`;

const volumeOf = (w: Workspace) => fake.volumes.get(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`)!;
const headOf = (w: Workspace) => [...volumeOf(w).keys()].at(-1)!;
const text = (content: string | Uint8Array | undefined) => (content === undefined || typeof content === 'string' ? content : new TextDecoder().decode(content));
const filesAt = (w: Workspace, version = headOf(w)) => new Map([...volumeOf(w).get(version)!].map(([path, content]) => [path, text(content)!]));

async function messageOf(w: Workspace, versionId: string) {
  const [row] = await db
    .select({ kind: configVersionPaths.authorKind, message: configVersionPaths.message })
    .from(configVersionPaths)
    .where(and(eq(configVersionPaths.projectId, w.projectId), eq(configVersionPaths.versionId, versionId)));
  return row ?? null;
}

async function operatorPut(projectId: string, feature: string, enabled: boolean | null) {
  const res = await app.request(`/v1/admin/api/projects/${projectId}/features`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${operator.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ feature, enabled }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function compiledAt(w: Workspace, version: string) {
  const [row] = await db.select().from(projects).where(eq(projects.projectId, w.projectId));
  return resolveCompiledAgentConfigForSession({ projectId: w.projectId, repoUrl: row!.repoUrl!, defaultBranch: row!.defaultBranch, manifestPath: 'kortix.yaml', gitAuthToken: null }, version);
}

/** `w` with `path_access` on: switched by the operator (the split runs). */
async function switched(volume: Record<string, string> = AGENTS_SPLIT) {
  const w = await workspace('on', { volume });
  expect((await operatorPut(w.projectId, 'path_access', true)).status).toBe(200);
  return w;
}

const change = (w: Workspace, files: Array<{ path: string; content: string }>, removes: string[] = []) =>
  call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: headOf(w), message: 'synthetic: change', files, removes });

describe('turning path_access on moves each connector and trigger into its own file (AD91)', () => {
  test('one version by Kortix: connectors/<slug>/connector.yaml, triggers/<slug>.yaml, the root keeps root keys and imports; the compiled config is unchanged', async () => {
    const w = await workspace('on', { volume: AGENTS_SPLIT });
    const base = headOf(w);
    const before = await compiledAt(w, base);

    expect((await operatorPut(w.projectId, 'path_access', true)).status).toBe(200);
    const head = headOf(w);
    expect(head).not.toBe(base);
    expect(await messageOf(w, head)).toEqual({ kind: 'system', message: 'Move each agent, connector, trigger and other resource into its own file' });

    const files = filesAt(w);
    expect(files.get('kortix.yaml')).toBe(ROOT_AFTER);
    expect(files.get('connectors/side-conn/connector.yaml')).toBe('connectors:\n  - slug: side-conn\n    provider: mcp\n    url: http://127.0.0.1:9/mcp\n');
    expect(parseManifestText(files.get('triggers/side-cron.yaml')!)).toEqual({ triggers: [{ slug: 'side-cron', type: 'cron', cron: '0 9 * * *', prompt: 'synthetic' }] });
    expect(files.get('triggers/side-later.yaml')).toContain('  - slug: side-later\n');

    const after = await compiledAt(w, head);
    expect(JSON.parse(after!).agent).toEqual(JSON.parse(before!).agent);
    expect(agentConfigEtag(after)).toBe(agentConfigEtag(before));

    // Off and on again: no version.
    expect((await operatorPut(w.projectId, 'path_access', false)).status).toBe(200);
    expect((await operatorPut(w.projectId, 'path_access', true)).status).toBe(200);
    expect(headOf(w)).toBe(head);
  });
});

describe('the default "Can list" (AD82) names each resource file', () => {
  test('a member who reads no file sees each new file and folder by name in Files and opens none: 403 list_only, in Files and on the raw route', async () => {
    const w = await switched();
    const member = await personWithId(w, { actions: ['project.read'] }, 'lister');
    const { driveId } = await ensureProjectDrive(w.accountId, w.projectId);
    const as = (path: string, init: RequestInit = {}) => app.request(path, { ...init, headers: { Authorization: `Bearer ${member.bearer}` } });
    const names = async (folder: string) => {
      const res = await as(`/v1/drives/${driveId}/files?path=${encodeURIComponent(folder)}`);
      return ((await res.json()) as { entries?: Array<{ path: string; access?: string }> }).entries?.map((e) => `${e.path}:${e.access}`).sort() ?? [];
    };
    expect(await names('/Config')).toEqual(expect.arrayContaining(['/Config/connectors:list', '/Config/triggers:list']));
    expect(await names('/Config/triggers')).toEqual(['/Config/triggers/side-cron.yaml:list', '/Config/triggers/side-later.yaml:list']);
    expect(await names('/Config/connectors')).toEqual(['/Config/connectors/side-conn:list']);
    for (const path of ['triggers/side-cron.yaml', 'connectors/side-conn/connector.yaml']) {
      const files = await as(`/v1/drives/${driveId}/files/content?path=${encodeURIComponent(`/Config/${path}`)}`);
      const raw = await as(`/v1/projects/${w.projectId}/files/content?path=${encodeURIComponent(path)}`);
      expect([path, files.status, ((await files.json()) as { code?: string }).code, raw.status, ((await raw.json()) as { code?: string }).code]).toEqual([path, 403, 'list_only', 403, 'list_only']);
    }
  });

  test('a collection folder that is no fixed config folder (app-configs, environments, extensions) lists at "Can list" in /Config and in its own listing, the level its sharing shows', async () => {
    const collections = 'apps:\n  web:\n    path: apps/web\nenvironments:\n  local:\n    name: Local fixture\n    repos: []\n    setup: []\nextensions:\n  pkg:\n    pi: npm:synthetic-pkg@1.0.0\n';
    const w = await switched({ ...AGENTS_SPLIT, 'kortix.yaml': `${AGENTS_SPLIT['kortix.yaml']}${collections}` });
    expect([...filesAt(w).keys()]).toEqual(expect.arrayContaining(['app-configs/web.yaml', 'environments/local.yaml', 'extensions/pkg.yaml']));
    const { driveId } = await ensureProjectDrive(w.accountId, w.projectId);
    // The owner's sharing view: everyone in the workspace at "Can list", from /Config.
    const sharing = await call(w, 'GET', `/v1/drives/${driveId}/access?path=${encodeURIComponent('/Config/app-configs')}`);
    expect((sharing.body.general as Array<{ principalType: string; path: string; level: string }>).filter((r) => r.principalType === 'workspace').map((r) => `${r.path}:${r.level}`)).toEqual(['/Config:list']);
    // A member who reads no file, and one whose role reads files (the `member` role): the same level everywhere.
    for (const actions of [['project.read'], ['project.read', 'project.file.read']]) {
      const member = await personWithId(w, { actions }, `collector${actions.length}`);
      const listing = async (folder: string) => {
        const res = await app.request(`/v1/drives/${driveId}/files?path=${encodeURIComponent(folder)}`, { headers: { Authorization: `Bearer ${member.bearer}` } });
        const body = (await res.json()) as { access?: string; entries?: Array<{ path: string; access?: string }> };
        return { status: res.status, access: body.access, entries: body.entries?.map((e) => `${e.path}:${e.access}`).sort() ?? [] };
      };
      const root = await listing('/Config');
      expect([actions, root.entries]).toEqual([actions, expect.arrayContaining(['/Config/app-configs:list', '/Config/environments:list', '/Config/extensions:list'])]);
      expect([actions, await listing('/Config/app-configs')]).toEqual([actions, { status: 200, access: 'list', entries: ['/Config/app-configs/web.yaml:list'] }]);
      expect([actions, await listing('/Config/environments')]).toEqual([actions, { status: 200, access: 'list', entries: ['/Config/environments/local.yaml:list'] }]);
    }
  });
});

describe('with path_access on, each resource is declared in its own file', () => {
  test('a connector declared in kortix.yaml: 422 config_resource_file_invalid with belongs_in, nothing saved; in its own file and imported: 200', async () => {
    const w = await switched();
    const head = headOf(w);
    const inline = `${ROOT_AFTER}connectors:\n  - slug: side-new\n    provider: mcp\n    url: http://127.0.0.1:9/new\n`;
    const refused = await change(w, [{ path: 'kortix.yaml', content: inline }]);
    expect([refused.status, refused.body.code, refused.body.belongs_in, refused.body.paths]).toEqual([422, 'config_resource_file_invalid', 'connectors/side-new/connector.yaml', ['kortix.yaml']]);
    expect(refused.body.error).toBe('Connector "side-new" is declared in kortix.yaml. Each connector has its own file: declare it in connectors/side-new/connector.yaml. Nothing was saved.');
    expect(headOf(w)).toBe(head);

    // In another connector's file: also refused, naming that file.
    const twice = await change(w, [{ path: 'connectors/side-conn/connector.yaml', content: `${filesAt(w).get('connectors/side-conn/connector.yaml')}  - slug: side-new\n    provider: mcp\n    url: http://127.0.0.1:9/new\n` }]);
    expect([twice.status, twice.body.code, twice.body.paths]).toEqual([422, 'config_resource_file_invalid', ['connectors/side-conn/connector.yaml']]);

    const own = await change(w, [
      { path: 'kortix.yaml', content: `${ROOT_AFTER}  - connectors/side-new/connector.yaml\n` },
      { path: 'connectors/side-new/connector.yaml', content: 'connectors:\n  - slug: side-new\n    provider: mcp\n    url: http://127.0.0.1:9/new\n' },
    ]);
    expect(own.status).toBe(200);
  });

  test('a trigger, a connector and an App made through the API each land in their own file; the root gains only the connector import', async () => {
    const w = await switched();
    const trigger = await call(w, 'POST', `/v1/projects/${w.projectId}/triggers`, { name: 'side-new', type: 'change_request', prompt_template: 'synthetic new' });
    expect(trigger.status).toBeLessThan(300);
    let files = filesAt(w);
    expect(files.get('kortix.yaml')).toBe(ROOT_AFTER);
    expect(files.get('triggers/side-new.yaml')).toContain('  - slug: side-new\n');

    const connector = await call(w, 'POST', `/v1/connectors/projects/${w.projectId}/connectors`, { slug: 'side-two', provider: 'mcp', url: 'http://127.0.0.1:9/two', auth: { type: 'none' } });
    expect(connector.status).toBe(200);
    files = filesAt(w);
    expect(files.get('kortix.yaml')).toBe(`${ROOT_AFTER}  - connectors/side-two/connector.yaml\n`);
    expect(files.get('connectors/side-two/connector.yaml')).toContain('  - slug: side-two\n');

    const created = await call(w, 'POST', `/v1/projects/${w.projectId}/apps`, { slug: 'web', name: 'Web', cpu: 2 });
    expect(created.status).toBe(201);
    files = filesAt(w);
    expect(files.get('kortix.yaml')).toBe(`${ROOT_AFTER}  - connectors/side-two/connector.yaml\n  - app-configs/\n`);
    expect(files.get('app-configs/web.yaml')).toMatch(/^apps:\n {2}web:\n/);

    // The last trigger the API deletes takes its file; the folder entry stays while another trigger file is there.
    expect((await call(w, 'DELETE', `/v1/projects/${w.projectId}/triggers/side-new`)).status).toBeLessThan(300);
    files = filesAt(w);
    expect(files.has('triggers/side-new.yaml')).toBe(false);
    expect(files.get('kortix.yaml')).toContain('  - triggers/\n');
  });

  test('a member who may create triggers but holds no write on /Config saves a new trigger file: section rights (AD29), as in kortix.yaml before', async () => {
    const w = await switched();
    const member = await personWithId(w, { actions: ['project.read', 'project.file.read', 'project.trigger.read', 'project.trigger.create'] }, 'triggermaker');
    // The trigger runs the default agent: the member may use it.
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'worker', principalType: 'member', principalId: member.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    const head = headOf(w);
    const made = await call({ ...w, token: member.bearer }, 'POST', `/v1/projects/${w.projectId}/triggers`, { name: 'side-member', type: 'change_request', prompt_template: 'synthetic member' });
    expect(made.status).toBeLessThan(300);
    expect(headOf(w)).not.toBe(head);
    expect(filesAt(w).get('triggers/side-member.yaml')).toContain('  - slug: side-member\n');
    // The same kind of file through the config route, by a member who reads /Config/triggers without project.trigger.create:
    // their suggestion, nothing saved.
    const reader = await personWithId(w, { actions: ['project.read', 'project.file.read', 'project.gitops.read'] }, 'triggerreader');
    await storeGrant(w, 'config', '/Config/triggers', { type: 'user', id: reader.userId }, 'read');
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'worker', principalType: 'member', principalId: reader.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    const before = headOf(w);
    const held = await call({ ...w, token: reader.bearer }, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: before,
      message: 'synthetic: a trigger file',
      files: [{ path: 'triggers/side-reader.yaml', content: 'triggers:\n  - slug: side-reader\n    type: cron\n    cron: "0 7 * * *"\n    prompt: synthetic\n' }],
      removes: [],
    });
    expect([held.status, held.body.status]).toEqual([202, 'held']);
    expect(headOf(w)).toBe(before);
  });

  test('a file the base holds, unimported, at a resource\'s own path takes its path right: a member with only section rights cannot overwrite it; a fresh path saves', async () => {
    // No trigger in the config: the root imports no `triggers/`, so a file there is not imported.
    const w = await switched({ ...AGENTS_SPLIT, 'kortix.yaml': AGENTS_SPLIT['kortix.yaml']!.replace(/triggers:\n[\s\S]*$/, '') });
    const KEPT = '# Synthetic notes another member keeps here.\nnotes: synthetic\n';
    const kept = await change(w, [
      { path: 'triggers/side-member.yaml', content: KEPT },
      { path: 'connectors/side-dormant/connector.yaml', content: KEPT },
    ]);
    expect(kept.status).toBe(200);
    const member = await personWithId(w, { actions: ['project.read', 'project.file.read', 'project.gitops.read', 'project.trigger.read', 'project.trigger.create', 'project.connector.write'] }, 'overwriter');
    await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: member.userId }, 'read');
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'worker', principalType: 'member', principalId: member.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    const as = { ...w, token: member.bearer };
    const head = headOf(w);

    // Through the triggers route: the trigger's own file exists, not imported.
    const made = await call(as, 'POST', `/v1/projects/${w.projectId}/triggers`, { name: 'side-member', type: 'change_request', prompt_template: 'synthetic member' });
    expect([made.status, made.body.code]).toEqual([403, 'config_level_insufficient']);
    expect(headOf(w)).toBe(head);

    // Through the config route, by a member who reads `kortix.yaml` and `/Config/connectors` and writes neither.
    await storeGrant(w, 'config', '/Config/connectors', { type: 'user', id: member.userId }, 'read');
    clearAuthorizeCaches();
    const connector = (base: string, slug: string) =>
      call(as, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
        base,
        message: `synthetic: connector ${slug}`,
        files: [
          { path: 'kortix.yaml', content: `${filesAt(w, base).get('kortix.yaml')}  - connectors/${slug}/connector.yaml\n` },
          { path: `connectors/${slug}/connector.yaml`, content: `connectors:\n  - slug: ${slug}\n    provider: mcp\n    url: http://127.0.0.1:9/${slug}\n` },
        ],
        removes: [],
      });
    // A path the base holds no file at: section rights save it (AD29).
    const fresh = await connector(head, 'side-fresh');
    expect([fresh.status, fresh.body.code]).toEqual([200, undefined]);
    const next = headOf(w);
    expect(next).not.toBe(head);
    // The kept file at the connector's own path: their suggestion, held; the file is unchanged.
    const held = await connector(next, 'side-dormant');
    expect([held.status, held.body.status]).toEqual([202, 'held']);
    expect(headOf(w)).toBe(next);
    expect(filesAt(w).get('triggers/side-member.yaml')).toBe(KEPT);
    expect(filesAt(w).get('connectors/side-dormant/connector.yaml')).toBe(KEPT);
  });

  test('renaming a resource file between .yaml and .yml keeps its entry: it takes the path right at both files, never section rights', async () => {
    const w = await switched();
    const member = await personWithId(w, { actions: ['project.read', 'project.file.read', 'project.gitops.read', 'project.trigger.read', 'project.trigger.create', 'project.trigger.delete'] }, 'twinrename');
    await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: member.userId }, 'read');
    await storeGrant(w, 'config', '/Config/triggers', { type: 'user', id: member.userId }, 'read');
    clearAuthorizeCaches();
    const head = headOf(w);
    const text = filesAt(w).get('triggers/side-cron.yaml')!;
    const renamed = await call({ ...w, token: member.bearer }, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: head,
      message: 'synthetic: the same trigger under .yml',
      files: [{ path: 'triggers/side-cron.yml', content: text }],
      removes: ['triggers/side-cron.yaml'],
    });
    // Read, no write on /Config/triggers: their suggestion, nothing saved.
    expect([renamed.status, renamed.body.status]).toEqual([202, 'held']);
    expect(headOf(w)).toBe(head);
    expect(filesAt(w).get('triggers/side-cron.yaml')).toBe(text);
    expect(filesAt(w).has('triggers/side-cron.yml')).toBe(false);
  });

  test('the misplaced-resource refusal names a file and an entry only to a caller who reads that file (AD61)', async () => {
    const w = await switched();
    // An unimported file, not shared with the member, that declares a trigger outside its own file.
    const kept = await change(w, [{ path: 'connectors/side-private/extra.yaml', content: 'triggers:\n  - slug: side-secret\n    type: cron\n    cron: "0 5 * * *"\n    prompt: synthetic\n' }]);
    expect(kept.status).toBe(200);
    const member = await personWithId(w, { actions: ['project.read', 'project.gitops.read', 'project.settings.write'] }, 'importer');
    await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: member.userId }, 'write');
    clearAuthorizeCaches();
    const head = headOf(w);
    const importIt = (as: Workspace) =>
      call(as, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
        base: head,
        message: 'synthetic: import a file',
        files: [{ path: 'kortix.yaml', content: `${filesAt(w).get('kortix.yaml')}  - connectors/side-private/extra.yaml\n` }],
        removes: [],
      });
    const blind = await importIt({ ...w, token: member.bearer });
    expect([blind.status, blind.body.code, blind.body.paths, blind.body.belongs_in]).toEqual([422, 'config_resource_file_invalid', undefined, undefined]);
    expect(blind.body.error).not.toContain('connectors/side-private/extra.yaml');
    expect(blind.body.error).not.toContain('side-secret');
    expect(headOf(w)).toBe(head);
    // The owner reads it: the refusal names the file, the entry and its own file.
    const owner = await importIt(w);
    expect([owner.status, owner.body.paths, owner.body.belongs_in]).toEqual([422, ['connectors/side-private/extra.yaml'], 'triggers/side-secret.yaml']);
  });

  test('a slug padded with spaces names the same entry as the runtime reads it: declared in kortix.yaml, 422 config_resource_file_invalid', async () => {
    const w = await switched();
    const head = headOf(w);
    const trigger = await change(w, [{ path: 'kortix.yaml', content: `${ROOT_AFTER}triggers:\n  - slug: " side-pad "\n    type: cron\n    cron: "0 7 * * *"\n    prompt: synthetic\n` }]);
    expect([trigger.status, trigger.body.code, trigger.body.belongs_in, trigger.body.paths]).toEqual([422, 'config_resource_file_invalid', 'triggers/side-pad.yaml', ['kortix.yaml']]);
    const connector = await change(w, [{ path: 'kortix.yaml', content: `${ROOT_AFTER}connectors:\n  - slug: "side-pad "\n    provider: mcp\n    url: http://127.0.0.1:9/pad\n` }]);
    expect([connector.status, connector.body.code, connector.body.belongs_in]).toEqual([422, 'config_resource_file_invalid', 'connectors/side-pad/connector.yaml']);
    expect(headOf(w)).toBe(head);
  });

  describe('an imports edit in kortix.yaml alone takes the rights of the resource files it activates or drops', () => {
    const rootEdit = (w: Workspace, token: string, root: string) =>
      call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: headOf(w), message: 'synthetic: imports', files: [{ path: 'kortix.yaml', content: root }], removes: [] });

    test('activating an unimported connector file asks write on it: 403 without read there, held with read', async () => {
      const w = await switched();
      expect((await change(w, [{ path: 'connectors/side-dormant/connector.yaml', content: 'connectors:\n  - slug: side-dormant\n    provider: mcp\n    url: http://127.0.0.1:9/dormant\n' }])).status).toBe(200);
      const member = await personWithId(w, { actions: ['project.read', 'project.gitops.read', 'project.connector.write'] }, 'activator');
      await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: member.userId }, 'read');
      clearAuthorizeCaches();
      const head = headOf(w);
      const root = `${filesAt(w).get('kortix.yaml')}  - connectors/side-dormant/connector.yaml\n`;
      const blind = await rootEdit(w, member.bearer, root);
      expect([blind.status, blind.body.code]).toEqual([403, 'config_level_insufficient']);
      await storeGrant(w, 'config', '/Config/connectors', { type: 'user', id: member.userId }, 'read');
      clearAuthorizeCaches();
      const held = await rootEdit(w, member.bearer, root);
      expect([held.status, held.body.status]).toEqual([202, 'held']);
      expect(headOf(w)).toBe(head);
    });

    test('dropping `triggers/` asks write on each trigger file, and manage where another person holds a grant', async () => {
      const w = await switched();
      const other = await personWithId(w, { actions: ['project.read'] }, 'sharedwith');
      await storeGrant(w, 'config', '/Config/triggers/side-cron.yaml', { type: 'user', id: other.userId }, 'read');
      const member = await personWithId(w, { actions: ['project.read', 'project.gitops.read', 'project.trigger.delete'] }, 'dropper');
      await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: member.userId }, 'read');
      await storeGrant(w, 'config', '/Config/triggers', { type: 'user', id: member.userId }, 'write');
      clearAuthorizeCaches();
      const head = headOf(w);
      const dropped = await rootEdit(w, member.bearer, filesAt(w).get('kortix.yaml')!.replace('  - triggers/\n', ''));
      expect([dropped.status, dropped.body.status, dropped.body.code, dropped.body.error]).toEqual([202, 'held']);
      expect(headOf(w)).toBe(head);
      // The owner drops it: applied, and both trigger files stay on the volume.
      const owner = await rootEdit(w, w.token, filesAt(w).get('kortix.yaml')!.replace('  - triggers/\n', ''));
      expect(owner.status).toBe(200);
      expect(filesAt(w).has('triggers/side-cron.yaml')).toBe(true);
    });

    test('a base that does not compile: dropping `triggers/` still asks manage where another person holds a grant, so a manager is held as on a base that compiles; the owner drops it', async () => {
      const w = await switched({ 'kortix.yaml': `# Synthetic resource fixture.\nproject:\n  name: Synthetic\ntriggers:\n  - slug: side-cron\n    type: cron\n    cron: "0 9 * * *"\n    prompt: synthetic\n  - slug: side-later\n    type: cron\n    cron: "0 18 * * *"\n    prompt: synthetic later\n` });
      const root = filesAt(w).get('kortix.yaml')!;
      expect(root).toContain('imports:\n  - triggers/\n');
      const other = await personWithId(w, { actions: ['project.read'] }, 'sharedwith');
      await storeGrant(w, 'config', '/Config/triggers/side-cron.yaml', { type: 'user', id: other.userId }, 'read');
      // A file the base imports does not read: the base does not compile, so it names no imported file.
      fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, { 'triggers/side-later.yaml': 'triggers: [\n' });
      const manager = await personWithId(w, { projectRole: 'manager' }, 'brokenbase');
      clearAuthorizeCaches();
      const head = headOf(w);
      const without = root.replace('imports:\n  - triggers/\n', '');
      const dropped = await rootEdit(w, manager.bearer, without);
      expect([dropped.status, dropped.body.status]).toEqual([202, 'held']);
      expect(headOf(w)).toBe(head);
      const owner = await rootEdit(w, w.token, without);
      expect(owner.status).toBe(200);
      expect(filesAt(w).has('triggers/side-cron.yaml')).toBe(true);
    });

    test('reordering the import entries asks settings.write: a member with only collection actions is held', async () => {
      const w = await switched();
      const member = await personWithId(w, { actions: ['project.read', 'project.gitops.read', 'project.connector.write', 'project.trigger.create', 'project.trigger.delete'] }, 'reorderer');
      await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: member.userId }, 'read');
      clearAuthorizeCaches();
      const head = headOf(w);
      const root = filesAt(w).get('kortix.yaml')!;
      const swapped = root.replace('  - connectors/side-conn/connector.yaml\n  - triggers/\n', '  - triggers/\n  - connectors/side-conn/connector.yaml\n');
      expect(swapped).not.toBe(root);
      const reordered = await rootEdit(w, member.bearer, swapped);
      expect([reordered.status, reordered.body.status]).toEqual([202, 'held']);
      expect(headOf(w)).toBe(head);
    });
  });

  test('flag off: the same trigger create writes kortix.yaml, as before', async () => {
    const w = await workspace('on', { volume: AGENTS_SPLIT });
    const trigger = await call(w, 'POST', `/v1/projects/${w.projectId}/triggers`, { name: 'side-new', type: 'change_request', prompt_template: 'synthetic new' });
    expect(trigger.status).toBeLessThan(300);
    const files = filesAt(w);
    expect(files.get('kortix.yaml')).toContain('  - slug: side-new\n');
    expect(files.has('triggers/side-new.yaml')).toBe(false);
  });
});

describe('the re-split of a workspace switched before AD91', () => {
  /** A workspace whose flag was turned on before AD91: agents split, resources still in the root. */
  async function switchedBefore(volume: Record<string, string> = AGENTS_SPLIT) {
    const w = await workspace('on', { volume });
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, path_access: true } } }).where(eq(projects.projectId, w.projectId));
    const [row] = await db.select().from(projects).where(eq(projects.projectId, w.projectId));
    return { w, row: row! };
  }

  test('dry run saves nothing; apply moves each entry in one version and keeps a read on kortix.yaml on the new files; a second run changes nothing', async () => {
    const { w, row } = await switchedBefore();
    const reader = await personWithId(w, { actions: ['project.read', 'project.file.read'] }, 'resplit');
    await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: reader.userId }, 'read');
    const base = headOf(w);

    const dry = await resplitResourceFiles(row, { apply: false });
    expect(dry).toMatchObject({ status: 'split', moved: { connectors: 1, triggers: 2 }, files: 4, removes: 0 });
    expect(dry.grantCopies).toBeGreaterThan(0);
    expect(headOf(w)).toBe(base);

    const applied = await resplitResourceFiles(row, { apply: true });
    expect(applied.status).toBe('split');
    expect(headOf(w)).not.toBe(base);
    expect(filesAt(w).get('kortix.yaml')).toBe(ROOT_AFTER);
    expect(await messageOf(w, headOf(w))).toEqual({ kind: 'system', message: 'Move each agent, connector, trigger and other resource into its own file' });
    const rows = await listConfigRows(w.projectId);
    const readerRows = rows.grants.filter((g) => g.principalId === reader.userId).map((g) => `${g.path} ${g.level}`).sort();
    expect(readerRows).toEqual(expect.arrayContaining(['/Config/connectors read', '/Config/kortix.yaml read', '/Config/triggers read']));

    // The person reads each new file at read through Files' access route.
    const { driveId } = await ensureProjectDrive(w.accountId, w.projectId);
    for (const path of ['/Config/triggers/side-cron.yaml', '/Config/connectors/side-conn/connector.yaml']) {
      const res = await app.request(`/v1/drives/${driveId}/access?path=${encodeURIComponent(path)}`, { headers: { Authorization: `Bearer ${reader.bearer}` } });
      expect([path, res.status, ((await res.json()) as { access?: string }).access]).toEqual([path, 200, 'read']);
    }

    const head = headOf(w);
    const again = await resplitResourceFiles(row, { apply: true });
    expect(again).toMatchObject({ status: 'unchanged', grantCopies: 0 });
    expect(headOf(w)).toBe(head);
  });

  describe('before the re-split, an imports edit that drops team.yaml (which declares a trigger) takes the rights of team.yaml, as a resource file does', () => {
    const TEAM = {
      ...AGENTS_SPLIT,
      'kortix.yaml': AGENTS_SPLIT['kortix.yaml']!.replace('  - agents/\n', '  - agents/\n  - team.yaml\n'),
      'team.yaml': 'triggers:\n  - slug: side-team\n    type: cron\n    cron: "0 6 * * *"\n    prompt: synthetic team\n',
    };
    const dropTeam = (w: Workspace, token: string) =>
      call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
        base: headOf(w),
        message: 'synthetic: drop team.yaml',
        files: [{ path: 'kortix.yaml', content: filesAt(w).get('kortix.yaml')!.replace('  - team.yaml\n', '') }],
        removes: [],
      });
    const dropper = async (w: Workspace) => {
      const member = await personWithId(w, { actions: ['project.read', 'project.gitops.read', 'project.settings.write', 'project.trigger.delete'] }, 'teamdrop');
      await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: member.userId }, 'read');
      return member;
    };

    test('a member with the section actions but no write on team.yaml: 403 when team.yaml is not shared with them, held when they read it; the owner drops it and team.yaml stays', async () => {
      const { w } = await switchedBefore(TEAM);
      const member = await dropper(w);
      clearAuthorizeCaches();
      const head = headOf(w);
      const blind = await dropTeam(w, member.bearer);
      expect([blind.status, blind.body.code]).toEqual([403, 'config_level_insufficient']);
      await storeGrant(w, 'config', '/Config/team.yaml', { type: 'user', id: member.userId }, 'read');
      clearAuthorizeCaches();
      const held = await dropTeam(w, member.bearer);
      expect([held.status, held.body.status]).toEqual([202, 'held']);
      expect(headOf(w)).toBe(head);
      const owner = await dropTeam(w, w.token);
      expect(owner.status).toBe(200);
      expect(filesAt(w).has('team.yaml')).toBe(true);
    });

    test('a base that does not compile (an import names a missing file): a manager who drops team.yaml with it is held where another person holds a grant on team.yaml; the owner drops both', async () => {
      const { w } = await switchedBefore(TEAM);
      const other = await personWithId(w, { actions: ['project.read'] }, 'teamshare');
      await storeGrant(w, 'config', '/Config/team.yaml', { type: 'user', id: other.userId }, 'read');
      const root = filesAt(w).get('kortix.yaml')!;
      fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, { 'kortix.yaml': root.replace('  - team.yaml\n', '  - team.yaml\n  - missing/extra.yaml\n') });
      const manager = await personWithId(w, { projectRole: 'manager' }, 'teambroken');
      clearAuthorizeCaches();
      const head = headOf(w);
      const repair = (token: string) =>
        call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: headOf(w), message: 'synthetic: repair imports', files: [{ path: 'kortix.yaml', content: root.replace('  - team.yaml\n', '') }], removes: [] });
      const held = await repair(manager.bearer);
      expect([held.status, held.body.status]).toEqual([202, 'held']);
      expect(headOf(w)).toBe(head);
      expect((await repair(w.token)).status).toBe(200);
      expect(filesAt(w).has('team.yaml')).toBe(true);
    });

    test('team.yaml declares an agent outside agents/: dropping it asks manage on that agent, so a member with project.settings.write and write on team.yaml gets 403 while the agent is not shared with them and is held with read on it; the owner drops it', async () => {
      const { w } = await switchedBefore({
        ...TEAM,
        'team.yaml': 'agents:\n  side-helper:\n    description: A synthetic helper.\n    tools: "*"\n',
      });
      const member = await personWithId(w, { actions: ['project.read', 'project.gitops.read', 'project.settings.write'] }, 'agentdrop');
      await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: member.userId }, 'read');
      await storeGrant(w, 'config', '/Config/team.yaml', { type: 'user', id: member.userId }, 'write');
      clearAuthorizeCaches();
      const head = headOf(w);
      const blind = await dropTeam(w, member.bearer);
      expect([blind.status, blind.body.code]).toEqual([403, 'config_level_insufficient']);
      await storeGrant(w, 'config', '/Config/agents/side-helper.yaml', { type: 'user', id: member.userId }, 'read');
      clearAuthorizeCaches();
      const held = await dropTeam(w, member.bearer);
      expect([held.status, held.body.status]).toEqual([202, 'held']);
      expect(headOf(w)).toBe(head);
      expect((await dropTeam(w, w.token)).status).toBe(200);
      expect(filesAt(w).has('team.yaml')).toBe(true);
    });

    test('an agent declared in agents/team.yaml under another name: dropping that file from imports asks manage on the agent, so a member with project.settings.write gets 403 while the agent is not shared with them; the owner drops it', async () => {
      const { w } = await switchedBefore({
        ...AGENTS_SPLIT,
        'kortix.yaml': AGENTS_SPLIT['kortix.yaml']!.replace('  - agents/\n', '  - agents/worker.yaml\n  - agents/team.yaml\n'),
        'agents/team.yaml': 'agents:\n  side-helper:\n    description: A synthetic helper.\n    tools: "*"\n',
      });
      const member = await personWithId(w, { actions: ['project.read', 'project.gitops.read', 'project.settings.write', 'project.agent.write'] }, 'stemdrop');
      await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: member.userId }, 'read');
      clearAuthorizeCaches();
      const head = headOf(w);
      const drop = (token: string) =>
        call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
          base: headOf(w),
          message: 'synthetic: drop agents/team.yaml',
          files: [{ path: 'kortix.yaml', content: filesAt(w).get('kortix.yaml')!.replace('  - agents/team.yaml\n', '') }],
          removes: [],
        });
      const blind = await drop(member.bearer);
      expect([blind.status, blind.body.code]).toEqual([403, 'config_level_insufficient']);
      expect(headOf(w)).toBe(head);
      expect((await drop(w.token)).status).toBe(200);
    });

    test('an agent removed in place from team.yaml, which stays imported: the edit asks manage on the agent, so a member with the agent and settings actions and write on team.yaml gets 403 while the agent is not shared with them; the owner removes it', async () => {
      const { w } = await switchedBefore({
        ...TEAM,
        'team.yaml': `agents:\n  side-helper:\n    description: A synthetic helper.\n    tools: "*"\n${TEAM['team.yaml']}`,
      });
      const member = await personWithId(w, { actions: ['project.read', 'project.gitops.read', 'project.settings.write', 'project.agent.write'] }, 'inplace');
      await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: member.userId }, 'read');
      await storeGrant(w, 'config', '/Config/team.yaml', { type: 'user', id: member.userId }, 'write');
      clearAuthorizeCaches();
      const head = headOf(w);
      const edit = (token: string) =>
        call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
          base: headOf(w),
          message: 'synthetic: remove side-helper',
          files: [{ path: 'team.yaml', content: TEAM['team.yaml']! }],
          removes: [],
        });
      const blind = await edit(member.bearer);
      expect([blind.status, blind.body.code]).toEqual([403, 'config_level_insufficient']);
      expect(headOf(w)).toBe(head);
      expect((await edit(w.token)).status).toBe(200);
      expect(filesAt(w).get('team.yaml')).toBe(TEAM['team.yaml']);
    });

    test('moving an agent from team.yaml into its own file asks read on the agent: a member with project.agent.write who names agents/<name>.yaml gets 403 while the agent is not shared with them; the owner moves it', async () => {
      const { w } = await switchedBefore({
        ...TEAM,
        'team.yaml': `agents:\n  side-helper:\n    description: A synthetic helper.\n    tools: "*"\n${TEAM['team.yaml']}`,
      });
      const member = await personWithId(w, { actions: ['project.read', 'project.gitops.read', 'project.settings.write', 'project.agent.write'] }, 'ownname');
      await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: member.userId }, 'read');
      await storeGrant(w, 'config', '/Config/team.yaml', { type: 'user', id: member.userId }, 'write');
      clearAuthorizeCaches();
      const head = headOf(w);
      const move = (token: string) =>
        call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
          base: headOf(w),
          message: 'synthetic: move side-helper',
          files: [
            { path: 'team.yaml', content: TEAM['team.yaml']! },
            { path: 'agents/side-helper.yaml', content: 'agents:\n  side-helper:\n    description: A replaced helper.\n    tools: "*"\n' },
          ],
          removes: [],
        });
      const blind = await move(member.bearer);
      expect([blind.status, blind.body.code]).toEqual([403, 'config_level_insufficient']);
      expect(headOf(w)).toBe(head);
      expect((await move(w.token)).status).toBe(200);
    });

    test('team.yaml declares a trigger with no slug (a base that compiles but does not validate): dropping it still asks write on team.yaml, 403 while it is not shared with the member', async () => {
      const { w } = await switchedBefore(TEAM);
      fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, { 'team.yaml': 'triggers:\n  - type: cron\n    cron: "0 6 * * *"\n    prompt: synthetic team\n' });
      const member = await dropper(w);
      clearAuthorizeCaches();
      const head = headOf(w);
      const blind = await dropTeam(w, member.bearer);
      expect([blind.status, blind.body.code]).toEqual([403, 'config_level_insufficient']);
      expect(headOf(w)).toBe(head);
      expect((await dropTeam(w, w.token)).status).toBe(200);
    });

    test('a base that does not compile, and an agent in team.yaml that IAM closes to a manager: removing it in place or dropping team.yaml answers the manager 409 config_invalid before any save; the owner drops team.yaml', async () => {
      const { w } = await switchedBefore({
        ...TEAM,
        'team.yaml': `agents:\n  side-helper:\n    description: A synthetic helper.\n    tools: "*"\n${TEAM['team.yaml']}`,
      });
      const root = filesAt(w).get('kortix.yaml')!;
      fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, { 'kortix.yaml': root.replace('  - team.yaml\n', '  - team.yaml\n  - missing/extra.yaml\n') });
      const manager = await personWithId(w, { projectRole: 'manager' }, 'closedmgr');
      const other = await personWithId(w, { actions: ['project.read'] }, 'agentkeeper');
      await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'side-helper', principalType: 'member', principalId: other.userId, grantedBy: w.owner });
      clearAuthorizeCaches();
      const head = headOf(w);
      const send = (token: string, files: Array<{ path: string; content: string }>) =>
        call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: headOf(w), message: 'synthetic: remove side-helper', files, removes: [] });
      const inPlace = await send(manager.bearer, [{ path: 'team.yaml', content: TEAM['team.yaml']! }]);
      const dropped = await send(manager.bearer, [{ path: 'kortix.yaml', content: root.replace('  - team.yaml\n', '') }]);
      expect([inPlace.status, inPlace.body.code, dropped.status, dropped.body.code]).toEqual([409, 'config_invalid', 409, 'config_invalid']);
      expect(headOf(w)).toBe(head);
      expect((await send(w.token, [{ path: 'kortix.yaml', content: root.replace('  - team.yaml\n', '') }])).status).toBe(200);
      expect(filesAt(w).has('team.yaml')).toBe(true);
    });

    test('a base that does not compile, a nested import: a manager whose repair also drops the import team.yaml makes of team/agents.yaml is held where another person holds a grant on team/agents.yaml', async () => {
      const { w } = await switchedBefore({
        ...TEAM,
        'team.yaml': 'imports:\n  - team/agents.yaml\n',
        'team/agents.yaml': 'agents:\n  side-helper:\n    description: A synthetic helper.\n    tools: "*"\n',
      });
      const other = await personWithId(w, { actions: ['project.read'] }, 'nestshare');
      await storeGrant(w, 'config', '/Config/team/agents.yaml', { type: 'user', id: other.userId }, 'read');
      const root = filesAt(w).get('kortix.yaml')!;
      fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, { 'kortix.yaml': root.replace('  - team.yaml\n', '  - team.yaml\n  - missing/extra.yaml\n') });
      const manager = await personWithId(w, { projectRole: 'manager' }, 'nestmgr');
      clearAuthorizeCaches();
      const head = headOf(w);
      const repair = (token: string) =>
        call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
          base: headOf(w),
          message: 'synthetic: repair and drop the nested import',
          files: [
            { path: 'kortix.yaml', content: root },
            { path: 'team.yaml', content: '# Synthetic: imports nothing now.\n' },
          ],
          removes: [],
        });
      const held = await repair(manager.bearer);
      expect([held.status, held.body.status, held.body.code ?? null, held.body.error ?? null]).toEqual([202, 'held', null, null]);
      expect(headOf(w)).toBe(head);
    });

    test('a base that does not compile, and a repair whose kortix.yaml quotes the imports key (the compiler then imports nothing): a manager is held where another person holds a grant on team.yaml', async () => {
      const { w } = await switchedBefore({
        'kortix.yaml': '# Synthetic resource fixture.\nimports:\n  - team.yaml\n',
        'team.yaml': TEAM['team.yaml']!,
      });
      const other = await personWithId(w, { actions: ['project.read'] }, 'quoteshare');
      await storeGrant(w, 'config', '/Config/team.yaml', { type: 'user', id: other.userId }, 'read');
      fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, { 'kortix.yaml': '# Synthetic resource fixture.\nimports:\n  - team.yaml\n  - missing/extra.yaml\n' });
      const manager = await personWithId(w, { projectRole: 'manager' }, 'quotemgr');
      clearAuthorizeCaches();
      const head = headOf(w);
      const quoted = await call({ ...w, token: manager.bearer }, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
        base: headOf(w),
        message: 'synthetic: quote the imports key',
        files: [{ path: 'kortix.yaml', content: '# Synthetic resource fixture.\n"imports":\n  - team.yaml\n' }],
        removes: [],
      });
      expect([quoted.status, quoted.body.status]).toEqual([202, 'held']);
      expect(headOf(w)).toBe(head);
    });

    test('team.yaml declares only an agent: dropping it asks write on team.yaml too, so a member who may manage the agent gets 403 while team.yaml is not shared with them', async () => {
      const { w } = await switchedBefore({
        ...TEAM,
        'team.yaml': 'agents:\n  side-helper:\n    description: A synthetic helper.\n    tools: "*"\n',
      });
      const member = await personWithId(w, { actions: ['project.read', 'project.gitops.read', 'project.settings.write', 'project.agent.write'] }, 'agentonly');
      await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: member.userId }, 'read');
      await storeGrant(w, 'config', '/Config/agents/side-helper.yaml', { type: 'user', id: member.userId }, 'read');
      clearAuthorizeCaches();
      const head = headOf(w);
      const blind = await dropTeam(w, member.bearer);
      expect([blind.status, blind.body.code]).toEqual([403, 'config_level_insufficient']);
      expect(headOf(w)).toBe(head);
      expect((await dropTeam(w, w.token)).status).toBe(200);
    });

    test('an imports edit that swaps agents/side-helper.yaml for a dormant agents/side-helper.yml asks manage and read on the agent: 403 for a member with only project.settings.write', async () => {
      const helper = (description: string) => `agents:\n  side-helper:\n    description: ${description}\n    tools: "*"\n`;
      const { w } = await switchedBefore({
        ...AGENTS_SPLIT,
        'kortix.yaml': AGENTS_SPLIT['kortix.yaml']!.replace('  - agents/\n', '  - agents/worker.yaml\n  - agents/side-helper.yaml\n'),
        'agents/side-helper.yaml': helper('The current helper.'),
        'agents/side-helper.yml': helper('A stale helper.'),
      });
      const member = await personWithId(w, { actions: ['project.read', 'project.gitops.read', 'project.settings.write'] }, 'ymlswap');
      await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: member.userId }, 'read');
      clearAuthorizeCaches();
      const head = headOf(w);
      const swap = (token: string) =>
        call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
          base: headOf(w),
          message: 'synthetic: swap the helper file',
          files: [{ path: 'kortix.yaml', content: filesAt(w).get('kortix.yaml')!.replace('agents/side-helper.yaml', 'agents/side-helper.yml') }],
          removes: [],
        });
      const blind = await swap(member.bearer);
      expect([blind.status, blind.body.code]).toEqual([403, 'config_level_insufficient']);
      expect(headOf(w)).toBe(head);
      expect((await swap(w.token)).status).toBe(200);
    });

    test('a base whose kortix.yaml does not parse names nothing it imported: a manager whose repair leaves team.yaml out is held where another person holds a grant on team.yaml; the owner repairs it', async () => {
      const { w } = await switchedBefore({
        'kortix.yaml': '# Synthetic resource fixture.\ndefault_agent: worker\nimports:\n  - agents/\n  - team.yaml\n',
        'agents/worker.yaml': 'agents:\n  worker:\n    description: The sessions agent.\n    tools: "*"\n',
        'team.yaml': TEAM['team.yaml']!,
      });
      const other = await personWithId(w, { actions: ['project.read'] }, 'unparsed');
      await storeGrant(w, 'config', '/Config/team.yaml', { type: 'user', id: other.userId }, 'read');
      const root = filesAt(w).get('kortix.yaml')!;
      fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, { 'kortix.yaml': `${root}broken: [unclosed\n` });
      const manager = await personWithId(w, { projectRole: 'manager' }, 'unparsedmgr');
      clearAuthorizeCaches();
      const head = headOf(w);
      const repair = (token: string) =>
        call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: headOf(w), message: 'synthetic: repair the root', files: [{ path: 'kortix.yaml', content: root.replace('  - team.yaml\n', '') }], removes: [] });
      const held = await repair(manager.bearer);
      expect([held.status, held.body.status, held.body.code]).toEqual([202, 'held', undefined]);
      expect(headOf(w)).toBe(head);
      expect((await repair(w.token)).status).toBe(200);
      expect(filesAt(w).has('team.yaml')).toBe(true);
    });

    test('write on team.yaml while another person holds a grant there: held, the drop asks manage (AD37)', async () => {
      const { w } = await switchedBefore(TEAM);
      const member = await dropper(w);
      await storeGrant(w, 'config', '/Config/team.yaml', { type: 'user', id: member.userId }, 'write');
      clearAuthorizeCaches();
      const alone = await dropTeam(w, member.bearer);
      expect(alone.status).toBe(200);
      const { w: shared } = await switchedBefore(TEAM);
      const again = await dropper(shared);
      await storeGrant(shared, 'config', '/Config/team.yaml', { type: 'user', id: again.userId }, 'write');
      const other = await personWithId(shared, { actions: ['project.read'] }, 'teamshare');
      await storeGrant(shared, 'config', '/Config/team.yaml', { type: 'user', id: other.userId }, 'read');
      clearAuthorizeCaches();
      const head = headOf(shared);
      const held = await dropTeam(shared, again.bearer);
      expect([held.status, held.body.status]).toEqual([202, 'held']);
      expect(headOf(shared)).toBe(head);
    });
  });

  test('a trigger from an imported file (team.yaml) beside one from kortix.yaml, and a spec beside a connector: a person who read only kortix.yaml reads what came from it, not the other trigger or the spec', async () => {
    const { w, row } = await switchedBefore({
      ...AGENTS_SPLIT,
      'kortix.yaml': AGENTS_SPLIT['kortix.yaml']!.replace('  - agents/\n', '  - agents/\n  - team.yaml\n'),
      'team.yaml': 'triggers:\n  - slug: side-team\n    type: cron\n    cron: "0 6 * * *"\n    prompt: synthetic team\n',
      // A spec beside the connector: the connectors folder is not fresh, and the connector's grant lands on its file only.
      'connectors/side-conn/openapi.json': '{"openapi":"3.0.0","info":{"title":"synthetic"}}\n',
    });
    // No `project.file.read`: the role rule gives no read in /Config, so only config rows open a file.
    const reader = await personWithId(w, { actions: ['project.read'] }, 'rootonly');
    await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: reader.userId }, 'read');
    const applied = await resplitResourceFiles(row, { apply: true });
    expect(applied).toMatchObject({ status: 'split', moved: { connectors: 1, triggers: 3 } });
    expect(filesAt(w).get('triggers/side-team.yaml')).toContain('  - slug: side-team\n');
    const rows = await listConfigRows(w.projectId);
    const readerRows = rows.grants.filter((g) => g.principalId === reader.userId).map((g) => `${g.path} ${g.level}`).sort();
    expect(readerRows).not.toContain('/Config/triggers read');

    const { driveId } = await ensureProjectDrive(w.accountId, w.projectId);
    const access = async (path: string) => {
      const res = await app.request(`/v1/drives/${driveId}/access?path=${encodeURIComponent(path)}`, { headers: { Authorization: `Bearer ${reader.bearer}` } });
      return [path, res.status, ((await res.json()) as { access?: string }).access];
    };
    expect(await access('/Config/triggers/side-cron.yaml')).toEqual(['/Config/triggers/side-cron.yaml', 200, 'read']);
    // A path the reader cannot read answers 404 (the read scope hides it).
    expect(await access('/Config/triggers/side-team.yaml')).toEqual(['/Config/triggers/side-team.yaml', 404, undefined]);
    expect(await access('/Config/connectors/side-conn/connector.yaml')).toEqual(['/Config/connectors/side-conn/connector.yaml', 200, 'read']);
    expect(await access('/Config/connectors/side-conn/openapi.json')).toEqual(['/Config/connectors/side-conn/openapi.json', 404, undefined]);
  });

  test('a "Can list" row on kortix.yaml (AD82) lands on each new file at list, never wider', async () => {
    const { w, row } = await switchedBefore();
    await withConfigGrantLock(w.projectId, () =>
      setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path: '/Config/kortix.yaml', principal: { type: 'project', id: w.projectId }, level: 'list', source: 'manual', grantedBy: w.owner }),
    );
    const applied = await resplitResourceFiles(row, { apply: true });
    expect(applied).toMatchObject({ status: 'split', moved: { connectors: 1, triggers: 2 } });
    const rows = await listConfigRows(w.projectId);
    const workspaceRows = (list: ReadonlyArray<{ path: string; audience: string; level: string }>) =>
      list.filter((r) => r.audience === 'workspace' && r.path !== '/Config').map((r) => `${r.path} ${r.level}`).sort();
    expect(workspaceRows(rows.listed)).toEqual(expect.arrayContaining(['/Config/connectors list', '/Config/kortix.yaml list', '/Config/triggers list']));
    // Never wider: the workspace gets no content level from it.
    expect(workspaceRows(rows.general)).toEqual([]);
  });

  test('flag off: 409 path_access_off, nothing saved', async () => {
    const w = await workspace('on', { volume: AGENTS_SPLIT });
    const [row] = await db.select().from(projects).where(eq(projects.projectId, w.projectId));
    const base = headOf(w);
    await expect(resplitResourceFiles(row!, { apply: true })).rejects.toMatchObject({ code: 'path_access_off', status: 409 });
    expect(headOf(w)).toBe(base);
  });
});
