/**
 * One tree (`config_one_tree`, One Tree Plan P5). Maps to spec §10b (DRIVE-40).
 *
 * The operator imports a split config and the project folder, then turns the
 * flag on: every file of `/Project` moves to its repository path on the config
 * volume, memory to `/Memory`, with the shares on them, and `/Project` is gone
 * for people. The box side is the daemon's own suite. Every fixture is
 * synthetic.
 */
import { flow } from '../core/flow';
import { waitForStatus } from '../core/poll';
import { openWorld } from '../fixtures/agent-principals';
import { makeFilesFolder } from '../fixtures/drive-folder';
import { asPlatformAdmin } from '../fixtures/enterprise-access';
import { setFeatureAsOperator } from '../fixtures/feature-flags';

const IMPORT = '/v1/admin/api/projects/:id/config-volume/import';
const FOLDER_IMPORT = '/v1/admin/api/projects/:id/project-folder/import';
const FEATURES = '/v1/admin/api/projects/:id/features';
const PROJECT_FEATURES = '/v1/workspaces/:projectId/features';
const DRIVES = '/v1/drives';
const FILES = '/v1/drives/:driveId/files';
const FILE = '/v1/drives/:driveId/files/content';
const ACCESS = '/v1/drives/:driveId/access';
const VERSIONS = '/v1/workspaces/:projectId/config/versions';
const STORE = '/v1/workspaces/:projectId/memory/stores/:store';
const STORE_PAGE = `${STORE}/pages/:name`;

/** The repository: a split config, a document, an app and memory. */
const REPO: Record<string, string> = {
  'kortix.yaml': ['project:', '  name: example-org-tree', 'default_agent: worker', 'imports:', '  - agents/', ''].join('\n'),
  'agents/worker.yaml': ['agents:', '  worker:', '    description: The sessions agent.', '    tools: "*"', '    kortix_permissions: [project.read, project.file.read]', ''].join('\n'),
  'docs/plan.md': '# Plan\n',
  'docs/notes.md': '# Notes\n',
  'apps/site/index.html': '<h1>Synthetic</h1>\n',
  'memory/facts.md': 'A synthetic fact.\n',
};
/** Each file of the project folder, before and after the switch, with its repository path. */
const MOVED: Array<[before: string, after: string, repo: string]> = [
  ['/Project/docs/plan.md', '/Config/docs/plan.md', 'docs/plan.md'],
  ['/Project/Apps/site/index.html', '/Config/apps/site/index.html', 'apps/site/index.html'],
  ['/Project/Memory/facts.md', '/Memory/facts.md', 'memory/facts.md'],
];

type Entry = { path: string; access: string };

const fail = (what: string, got: unknown): never => {
  throw new Error(`${what}; got ${typeof got === 'string' ? got : JSON.stringify(got)}`);
};

flow(
  'DRIVE-40',
  {
    domain: 'drives',
    requires: ['database', 'configVolume'],
    timeoutMs: 240_000,
    routes: [`POST ${IMPORT}`, `POST ${FOLDER_IMPORT}`, `PUT ${FEATURES}`, `PATCH ${PROJECT_FEATURES}`, `GET ${DRIVES}`, `GET ${FILES}`, `GET ${FILE}`, `PUT ${FILE}`, `GET ${ACCESS}`, `PUT ${ACCESS}`, `GET ${VERSIONS}`, `GET ${STORE}`, `GET ${STORE_PAGE}`, `PUT ${STORE_PAGE}`],
  },
  async (ctx) => {
    const { team, project, world } = await openWorld(ctx);
    const operator = asPlatformAdmin(ctx);
    const owner = ctx.client.as(ctx.P.OWNER);
    const member = await team.addMember('member');
    await team.grantProjectRole(project.id, member.userId!, 'member');
    const asMember = ctx.client.as(member);
    const id = { params: { id: project.id } };
    const oneTree = (enabled: boolean) => operator.put(FEATURES, { feature: 'config_one_tree', enabled }, id);
    let driveId = '';
    const at = (path: string) => ({ params: { driveId }, query: { path } });
    const names = async (as: typeof owner, path: string) => (await as.get(FILES, at(path))).status(200).json<{ entries: Entry[] }>().entries.map((e) => e.path);
    const read = async (as: typeof owner, path: string) => (await as.get(FILE, at(path))).status(200).text();
    const levelOf = async (as: typeof owner, path: string) => (await as.get(ACCESS, at(path))).status(200).json<{ access: string }>().access;
    const head = async () => (await owner.get(VERSIONS, { params: { projectId: project.id }, query: { limit: 1 } })).status(200).json<{ head: string }>().head;

    try {
      await ctx.step('the repository is committed and its config imported; config_one_tree before path_access → 409 feature_requires_flag; config_volume and path_access on → 200 each', async () => {
        await world.commitToMain(REPO, 'ke2e: a repository for one tree');
        (await operator.post(IMPORT, undefined, id)).status(200).body().has('$.status', 'imported');
        (await oneTree(true)).status(409).body().has('$.code', 'feature_requires_flag');
      });

      await ctx.step('the operator copies the other files into /Project → 200 copied; OWNER reads each of them there', async () => {
        driveId = (await owner.get(DRIVES, { query: { projectId: project.id } })).status(200).json<{ drives: Array<{ driveId: string }> }>().drives[0]!.driveId;
        await makeFilesFolder(owner, driveId, '/Sales');
        (await operator.post(FOLDER_IMPORT, undefined, id)).status(200).body().has('$.status', 'copied');
        await setFeatureAsOperator(ctx, project.id, 'config_volume', true);
        await setFeatureAsOperator(ctx, project.id, 'path_access', true);
        for (const [before, , repo] of MOVED) if ((await read(owner, before)) !== REPO[repo]) fail(`${before} holds the file of git`, before);
      });

      await ctx.step('OWNER shares /Project/docs with the member at write → 200; the member edits /Project/docs/plan.md; an owner turning config_one_tree on → 403 feature_operator_only', async () => {
        await waitForStatus(() => asMember.get(DRIVES, { query: { projectId: project.id } }), 200);
        (await owner.put(ACCESS, { path: '/Project/docs', principalType: 'user', principalId: member.userId, level: 'write' }, { params: { driveId } })).status(200);
        (await asMember.put(FILE, '# Plan, edited\n', { ...at('/Project/docs/plan.md'), raw: true })).status(200);
        (await owner.patch(PROJECT_FEATURES, { feature: 'config_one_tree', enabled: true }, { params: { projectId: project.id } })).status(403).body().has('$.code', 'feature_operator_only');
      });

      const wiki = (store: string, name: string) => ({ params: { projectId: project.id, store, name }, query: store === 'agent' ? { agent: 'worker' } : {} });
      const saveNote = async (store: string, name: string, body: string, etag?: string) =>
        (await owner.put(STORE_PAGE, { type: 'note', description: `About ${name}`, body, ...(etag ? { etag } : {}) }, wiki(store, name))).status(etag ? 200 : 201).json<{ path: string; etag: string }>();
      await ctx.step('memory_v2 on: OWNER saves a wiki page and a page of the worker agent → 201 in /Project/Memory', async () => {
        await setFeatureAsOperator(ctx, project.id, 'memory_v2', true);
        const paths = [(await saveNote('workspace', 'ship-day', 'We ship on Tuesday.')).path, (await saveNote('agent', 'tag-first', 'Tag before a deploy.')).path];
        if (paths.join() !== '/Project/Memory/ship-day.md,/Project/Memory/agents/worker/tag-first.md') fail('the pages are in the project folder', paths);
      });

      const before: Record<string, string> = {};
      await ctx.step('the operator turns config_one_tree on → 200; each file is at its repository path with its last bytes, and memory in /Memory', async () => {
        for (const [path] of [...MOVED, ['/Project/docs/notes.md']] as Array<[string]>) {
          const level = await asMember.get(ACCESS, at(path));
          before[path] = level.statusCode === 200 ? level.json<{ access: string }>().access : 'none';
        }
        (await oneTree(true)).status(200).body().has('$.enabled', true);
        for (const [, after, repo] of MOVED) {
          const want = repo === 'docs/plan.md' ? '# Plan, edited\n' : REPO[repo];
          const got = await read(owner, after);
          if (got !== want) fail(`${after} holds ${JSON.stringify(want)}`, got);
        }
      });

      await ctx.step('the member has the level they had on each moved file: write below docs, and no more elsewhere', async () => {
        for (const [old, now] of [...MOVED.map(([a, b]) => [a, b]), ['/Project/docs/notes.md', '/Config/docs/notes.md']] as Array<[string, string]>) {
          const answer = await asMember.get(ACCESS, at(now));
          const level = answer.statusCode === 200 ? answer.json<{ access: string }>().access : 'none';
          // "Can list" shows a name and no content: it is no more than none.
          if (level !== before[old] && !(before[old] === 'none' && level === 'list')) fail(`${now} at ${before[old]}, as ${old} was`, level);
        }
        if ((await levelOf(asMember, '/Config/docs/plan.md')) !== 'write') fail('the share moved with the folder', await levelOf(asMember, '/Config/docs/plan.md'));
      });

      await ctx.step('/Project is gone: not listed, its files → 404, a save there → 404', async () => {
        const root = await names(owner, '/');
        if (root.includes('/Project') || !root.includes('/Memory') || !root.includes('/Config')) fail('/Config and /Memory, and no /Project', root);
        (await owner.get(FILE, at('/Project/docs/plan.md'))).status(404);
        (await owner.put(FILE, 'x\n', { ...at('/Project/docs/plan.md'), raw: true })).status(404);
      });

      await ctx.step('the member edits /Config/docs/plan.md → 200, a new config version; OWNER edits /Memory/facts.md → 200, no config version; both read back', async () => {
        const start = await head();
        (await asMember.put(FILE, '# Plan, again\n', { ...at('/Config/docs/plan.md'), raw: true })).status(200);
        const saved = await head();
        if (saved === start) fail('a new version', saved);
        (await owner.put(FILE, 'A new synthetic fact.\n', { ...at('/Memory/facts.md'), raw: true })).status(200);
        if ((await head()) !== saved) fail('memory makes no config version', await head());
        if ((await read(owner, '/Config/docs/plan.md')) !== '# Plan, again\n' || (await read(owner, '/Memory/facts.md')) !== 'A new synthetic fact.\n') fail('both edits read back', 'other bytes');
      });

      await ctx.step('the memory stores moved too: both pages open from /Memory; a save naming the version → 200 there, one naming the older version → 409; the wiki lists the old and the new page', async () => {
        const page = (await owner.get(STORE_PAGE, wiki('workspace', 'ship-day'))).status(200).json<{ path: string; body: string; etag: string }>();
        if (page.path !== '/Memory/ship-day.md' || page.body !== 'We ship on Tuesday.') fail('the wiki page moved', page);
        (await owner.get(STORE_PAGE, wiki('agent', 'tag-first'))).status(200).body().has('$.path', '/Memory/agents/worker/tag-first.md');
        await saveNote('workspace', 'ship-day', 'We ship on Thursday.', page.etag);
        (await owner.put(STORE_PAGE, { type: 'note', description: 'Stale', body: 'stale', etag: page.etag }, wiki('workspace', 'ship-day'))).status(409).body().has('$.code', 'version_conflict');
        if (!(await read(owner, '/Memory/ship-day.md')).includes('We ship on Thursday.')) fail('Files shows the save', await read(owner, '/Memory/ship-day.md'));
        if ((await saveNote('workspace', 'after-switch', 'Saved with one tree.')).path !== '/Memory/after-switch.md') fail('a new page is in /Memory', 'elsewhere');
        const listed = (await owner.get(STORE, { params: { projectId: project.id, store: 'workspace' } })).status(200).json<{ folder: string; entries: Array<{ name: string }> }>();
        if (listed.folder !== '/Memory' || listed.entries.map((entry) => entry.name).sort().join() !== 'after-switch,facts,ship-day') fail('the wiki lists /Memory', listed);
      });

      await ctx.step('on again → 200 with no new version; config_one_tree, path_access or config_volume off → 409 one_tree_off_refused, and the edits stay', async () => {
        const start = await head();
        (await oneTree(true)).status(200);
        for (const feature of ['config_one_tree', 'path_access', 'config_volume']) {
          (await operator.put(FEATURES, { feature, enabled: false }, id)).status(409).body().has('$.code', 'one_tree_off_refused');
        }
        if ((await head()) !== start) fail('the head is unchanged', await head());
        if ((await read(owner, '/Config/docs/plan.md')) !== '# Plan, again\n') fail('the edit stays', 'other bytes');
      });
    } finally {
      await world.close();
    }
  },
);

flow(
  'DRIVE-41',
  {
    domain: 'drives',
    requires: ['database', 'configVolume'],
    timeoutMs: 180_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, `GET ${DRIVES}`, `GET ${FILE}`, `GET ${FILES}`, `PUT ${FILE}`],
  },
  async (ctx) => {
    const { project, world } = await openWorld(ctx);
    const operator = asPlatformAdmin(ctx);
    const owner = ctx.client.as(ctx.P.OWNER);
    const id = { params: { id: project.id } };
    try {
      let driveId = '';
      await ctx.step('a workspace whose config is imported and whose other files were never copied by hand; config_volume on → 200, and /Project holds them', async () => {
        await world.commitToMain(REPO, 'ke2e: a repository for one tree');
        (await operator.post(IMPORT, undefined, id)).status(200);
        await setFeatureAsOperator(ctx, project.id, 'config_volume', true);
        await setFeatureAsOperator(ctx, project.id, 'path_access', true);
        driveId = (await owner.get(DRIVES, { query: { projectId: project.id } })).status(200).json<{ drives: Array<{ driveId: string }> }>().drives[0]!.driveId;
        const copied = await owner.get(FILE, { params: { driveId }, query: { path: '/Project/docs/plan.md' } });
        if (copied.status(200).text() !== REPO['docs/plan.md']) fail('/Project holds the file of git', copied.text());
        await makeFilesFolder(owner, driveId, '/Sales');
      });

      await ctx.step('config_one_tree on → 200: /Config lists docs, /Sales still opens', async () => {
        (await operator.put(FEATURES, { feature: 'config_one_tree', enabled: true }, id)).status(200).body().has('$.enabled', true);
        const listed = (await owner.get(FILES, { params: { driveId }, query: { path: '/Config' } })).status(200).json<{ entries: Entry[] }>().entries.map((e) => e.path);
        if (!listed.includes('/Config/docs')) fail('docs is in /Config', listed);
        (await owner.get(FILE, { params: { driveId }, query: { path: '/Sales/notes.md' } })).status(200);
      });
    } finally {
      await world.close();
    }
  },
);
