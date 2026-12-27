/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * stored general access (Drive-style Access Plan A2.12, AD47) leaves
 * workspace content (`memory/`, `apps/<slug>/`) to IAM on a read IAM opened
 * (`project.file.read`), but never a file the agent and skill scope hides
 * there (Strix review 3 of PR6f).
 *
 * After the switch, a version another writer lands (a sandbox, the import:
 * not the config change path) declares an agent `secret` whose `prompt_file`
 * is `memory/secret.md`, an agent `keeper` whose `prompt_file` is
 * `apps/site/keeper.md`, a skill `hidden` at `apps/site/skills/hidden` and a
 * skill `vault` at `memory/skills/vault`. The config change path refuses such
 * a declaration with `path_access` on (AD49, the last two describes): every
 * key the manifest names a file or folder with (imports, `prompt_file` of
 * agents and commands, skills, tools, environment dockerfiles, connector
 * specs), as the switch refuses such an agent prompt declared before it. A grant names each of them for one
 * member (OPEN), so IAM closes them to every other member (CLOSED); both
 * hold `project.file.read`. CLOSED gets 404 for each such file (read and raw
 * read), does not see it in a listing, and cannot take an archive that holds
 * it; OPEN reads all of it. A content file no declaration names
 * (`apps/site/index.html`, `memory/notes.md`, `apps/plain/index.html`)
 * follows IAM for both, and CLOSED takes the archive of `apps/plain`. Every
 * fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { CONFIG, LISTS, inOwnFile, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { personWithId } = await import('./helpers/path-access-fixtures');
const { upsertResourceGrant } = await import('../iam');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { eq } = await import('drizzle-orm');
const { configVolumes, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');

const world = pathAccessSeedWorld('kortix-general-content-');
const { fx, workspaceAt } = world;

beforeAll(() => world.setup('integration-path-access-general-content'));
afterAll(() => world.teardown());

const READS_FILES = ['project.read', 'project.file.read'];
const skillMd = (name: string) => `---\nname: ${name}\ndescription: synthetic\n---\n\n# ${name}\n`;
const promptAgent = (name: string, prompt: string) =>
  `agents:\n  ${name}:\n    description: Synthetic.\n    prompt_file: ${prompt}\n    tools: "*"\n    kortix_permissions: [project.read]\n    connectors: []\n    secrets: []\n`;

/** Workspace content on the volume before the switch: two prompts, two skill folders, and two files no declaration will name. */
const CONTENT: Record<string, string> = {
  'memory/secret.md': 'You are secret. A synthetic prompt.\n',
  'apps/site/keeper.md': 'You are keeper. A synthetic prompt.\n',
  'apps/site/skills/hidden/SKILL.md': skillMd('hidden'),
  'apps/site/skills/hidden/references/notes.md': 'Synthetic reference.\n',
  'memory/skills/vault/SKILL.md': skillMd('vault'),
  'apps/site/index.html': '<p>synthetic</p>\n',
  'memory/notes.md': 'Synthetic notes.\n',
  'apps/plain/index.html': '<p>synthetic plain</p>\n',
};

/** The files of what IAM closes to CLOSED. */
const SCOPED = ['memory/secret.md', 'apps/site/keeper.md', 'apps/site/skills/hidden/SKILL.md', 'apps/site/skills/hidden/references/notes.md', 'memory/skills/vault/SKILL.md'];
/** Content no declaration names: IAM decides it. */
const PLAIN = ['apps/site/index.html', 'memory/notes.md', 'apps/plain/index.html'];

/**
 * The files that declare the content of CONTENT: an agent `secret` whose `prompt_file` is `memory/secret.md`, an agent
 * `keeper` whose `prompt_file` is `apps/site/keeper.md`, a skill `hidden` at `apps/site/skills/hidden` and a skill
 * `vault` at `memory/skills/vault`.
 */
function declarations(w: Workspace): Record<string, string> {
  return {
    'kortix.yaml': fx.fileAtHead(w, 'kortix.yaml')!.replace('  triage: skills/triage\n', '  triage: skills/triage\n  hidden: apps/site/skills/hidden\n  vault: memory/skills/vault\n'),
    'agents/secret.yaml': promptAgent('secret', 'memory/secret.md'),
    'agents/keeper.yaml': promptAgent('keeper', 'apps/site/keeper.md'),
  };
}
/** The four content paths {@link declarations} names. */
const DECLARED = ['apps/site/keeper.md', 'apps/site/skills/hidden', 'memory/secret.md', 'memory/skills/vault'];

/** The owner's config change that writes {@link declarations} through the config change path. */
async function declareContent(w: Workspace) {
  return call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
    base: fx.headOf(w),
    message: 'synthetic: declare content',
    files: Object.entries(declarations(w)).map(([path, content]) => ({ path, content })),
    removes: [],
  });
}

/** {@link declarations} landed as another writer (a sandbox, the import) saves them: a new version, and the head moved to it. */
async function landDeclarations(w: Workspace): Promise<void> {
  const id = world.fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, declarations(w));
  await db.update(configVolumes).set({ headVersionId: id }).where(eq(configVolumes.projectId, w.projectId));
}

/** A seeded workspace (general access stored) whose config declares CONTENT; CLOSED and OPEN, both with `project.file.read`. */
async function world2() {
  const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT });
  await landDeclarations(w);
  const closed = await personWithId(w, { actions: READS_FILES }, 'closed');
  const open = await personWithId(w, { actions: READS_FILES }, 'open');
  for (const [resourceType, resourceId] of [['agent', 'secret'], ['agent', 'keeper'], ['skill', 'hidden'], ['skill', 'vault']] as const) {
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType, resourceId, principalType: 'member', principalId: open.userId, grantedBy: w.owner });
  }
  clearAuthorizeCaches();
  const as = (bearer: string): Workspace => ({ ...w, token: bearer });
  return { w, closed: as(closed.bearer), open: as(open.bearer) };
}

const files = (w: Workspace) => `/v1/projects/${w.projectId}/files`;
const q = encodeURIComponent;
const read = async (as: Workspace, path: string) => (await call(as, 'GET', `${files(as)}/content?path=${q(path)}`)).status;
const raw = async (as: Workspace, path: string) => (await call(as, 'GET', `${files(as)}/raw?path=${q(path)}`)).status;
const listed = async (as: Workspace, folder: string) => {
  // A recursive list answers an array of files; a directory page answers `{ entries }`.
  const r = await call(as, 'GET', `${files(as)}?path=${q(folder)}`);
  const body = r.body as unknown;
  const rows = (Array.isArray(body) ? body : ((body as { entries?: unknown[] }).entries ?? [])) as Array<{ path?: string; name?: string }>;
  return { status: r.status, entries: rows.map((e) => e.path ?? e.name ?? '').sort() };
};
const archive = async (as: Workspace, folder: string) => (await call(as, 'GET', `${files(as)}/archive?path=${q(folder)}`)).status;

/** The workspace has its `/Project`: the switch has no file to bring, and goes straight to the agents. */
const FOLDER_MADE = { project_folder: { made_at: '2026-01-01T00:00:00.000Z', git_sha: '1'.repeat(40) } };

describe('stored general access and workspace content the scope hides (Strix review 3)', () => {
  test('CLOSED: a closed agent prompt or skill file under memory/ or apps/<slug>/ → 404 (read, raw); OPEN reads it (200); content no declaration names follows IAM for both (200)', async () => {
    const { closed, open } = await world2();
    for (const path of SCOPED) {
      expect(`${path} ${await read(closed, path)} ${await raw(closed, path)}`).toBe(`${path} 404 404`);
      expect(`${path} ${await read(open, path)} ${await raw(open, path)}`).toBe(`${path} 200 200`);
    }
    for (const path of PLAIN) {
      expect(`${path} ${await read(closed, path)} ${await raw(closed, path)}`).toBe(`${path} 200 200`);
      expect(`${path} ${await read(open, path)}`).toBe(`${path} 200`);
    }
  });

  test('CLOSED: a listing of memory/, apps/site/ and their skill folders leaves the hidden files out; OPEN lists them; the plain content stays listed for both', async () => {
    const { closed, open } = await world2();
    const memoryClosed = await listed(closed, 'memory');
    const memoryOpen = await listed(open, 'memory');
    expect(memoryClosed.status).toBe(200);
    expect(memoryOpen.status).toBe(200);
    expect(memoryClosed.entries.some((p) => p.endsWith('secret.md'))).toBe(false);
    expect(memoryOpen.entries.some((p) => p.endsWith('secret.md'))).toBe(true);
    expect(memoryClosed.entries.some((p) => p.endsWith('notes.md'))).toBe(true);
    const siteClosed = await listed(closed, 'apps/site');
    const siteOpen = await listed(open, 'apps/site');
    expect(siteClosed.entries.some((p) => p.endsWith('keeper.md'))).toBe(false);
    expect(siteOpen.entries.some((p) => p.endsWith('keeper.md'))).toBe(true);
    expect(siteClosed.entries.some((p) => p.endsWith('index.html'))).toBe(true);
    // The closed skill folders themselves.
    expect((await listed(closed, 'apps/site/skills/hidden')).entries).toEqual([]);
    expect((await listed(closed, 'memory/skills/vault')).entries).toEqual([]);
    expect((await listed(open, 'apps/site/skills/hidden')).entries.some((p) => p.endsWith('SKILL.md'))).toBe(true);
  });

  test('CLOSED: an archive of a closed skill folder, or of a folder that holds a hidden file, is refused; OPEN takes each (200); an archive of plain content is 200 for CLOSED', async () => {
    const { closed, open } = await world2();
    for (const folder of ['apps/site/skills/hidden', 'memory/skills/vault', 'apps/site', 'memory']) {
      expect(`${folder} ${await archive(closed, folder) === 200 ? 'served' : 'refused'}`).toBe(`${folder} refused`);
      expect(`${folder} ${await archive(open, folder)}`).toBe(`${folder} 200`);
    }
    // A content folder that holds no hidden file follows IAM.
    expect(await archive(closed, 'apps/plain')).toBe(200);
  });
});

describe('a declaration that names workspace content (AD49)', () => {
  test("after the switch, the owner's config change that points prompt_file at memory/ and apps/<slug>/ files and declares skills under both: 400 config_path_invalid naming each, nothing saved", async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT });
    const head = fx.headOf(w);
    const r = await declareContent(w);
    expect([r.status, r.body.code, [...((r.body.paths as string[] | undefined) ?? [])].sort()]).toEqual([400, 'config_path_invalid', DECLARED]);
    expect(String(r.body.error)).toContain('workspace content');
    expect(fx.headOf(w)).toBe(head);
    expect(fx.fileAtHead(w, 'agents/secret.yaml')).toBeNull();
  });

  test('a declaration the head already holds stays: a change that edits another file saves (200), and one that adds a new content declaration beside it is refused naming the new one alone', async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT });
    await landDeclarations(w);
    const edit = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: fx.headOf(w), message: 'synthetic: edit the skill', files: [{ path: 'skills/triage/SKILL.md', content: skillMd('triage').replace('synthetic', 'edited') }], removes: [],
    });
    expect([edit.status, edit.body.status]).toEqual([200, 'applied']);
    const more = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: fx.headOf(w), message: 'synthetic: one more', files: [{ path: 'agents/notes.yaml', content: promptAgent('notes', 'memory/notes.md') }], removes: [],
    });
    expect([more.status, more.body.code, more.body.paths]).toEqual([400, 'config_path_invalid', ['memory/notes.md']]);
  });

  test('an agent session that points its own prompt_file at memory/: 400 config_path_invalid, never held', async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT });
    const head = fx.headOf(w);
    const { bearer } = await fx.agentSession(w, w.owner, LISTS.writer!, 'writer');
    const r = await call(bearer, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: head, message: 'synthetic: a prompt in memory', files: [{ path: 'agents/writer.yaml', content: promptAgent('writer', 'memory/notes.md') }], removes: [],
    });
    expect([r.status, r.body.code, r.body.paths, r.body.held ?? null]).toEqual([400, 'config_path_invalid', ['memory/notes.md'], null]);
    expect(fx.headOf(w)).toBe(head);
  });

  test('flag off: the same change is applied (200), and the head keeps the prompt_file lines', async () => {
    const w = await fx.workspace('on', { main: { ...CONFIG, ...CONTENT }, volume: { ...CONFIG, ...CONTENT } });
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, change_request_automerge: true } } }).where(eq(projects.projectId, w.projectId));
    const r = await declareContent(w);
    expect([r.status, r.body.status ?? null, r.body.code ?? null]).toEqual([200, 'applied', null]);
    expect(fx.fileAtHead(w, 'agents/secret.yaml')).toContain('prompt_file: memory/secret.md');
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain('vault: memory/skills/vault');
  });

  test('the switch refuses a workspace whose agent declares a prompt_file under memory/ or apps/<slug>/ before it: 400 config_path_invalid naming both prompts', async () => {
    const before = {
      ...CONFIG,
      ...CONTENT,
      'agents/secret.yaml': promptAgent('secret', 'memory/secret.md'),
      'agents/keeper.yaml': promptAgent('keeper', 'apps/site/keeper.md'),
    };
    const w = await fx.workspace('on', { main: before, volume: before });
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, change_request_automerge: true } } }).where(eq(projects.projectId, w.projectId));
    const r = await world.operatorPut(w.projectId, 'path_access', true);
    expect([r.status, r.body.code ?? null, [...((r.body.paths as string[] | undefined) ?? [])].sort()]).toEqual([400, 'config_path_invalid', ['apps/site/keeper.md', 'memory/secret.md']]);
  });
});

/** `root` with `entry` added to its top-level map `key`, which it adds when the root has none. */
const section = (root: string, key: string, entry: string) => (root.includes(`\n${key}:\n`) ? root.replace(`\n${key}:\n`, `\n${key}:\n${entry}`) : `${root}${key}:\n${entry}`);

/** One root change per key the manifest names a file with, each naming workspace content; the content it names. */
const KEY_CASES: Array<[key: string, edit: (root: string) => string, path: string]> = [
  ['an import', (root) => root.replace('  - agents/\n', '  - agents/\n  - memory/extra.yaml\n'), 'memory/extra.yaml'],
  ["a command's prompt_file", (root) => `${root}commands:\n  ship:\n    description: Synthetic.\n    prompt_file: memory/notes.md\n`, 'memory/notes.md'],
  ['a tool', (root) => `${root}tools:\n  lookup: apps/site/x.ts\n`, 'apps/site/x.ts'],
  ["an environment's dockerfile", (root) => `${root}environments:\n  base:\n    dockerfile: memory/base.containerfile\n`, 'memory/base.containerfile'],
  // After the switch the root declares no connector (AD91): the path check answers before the file check.
  ["a connector's spec", (root) => section(root, 'connectors', '  - slug: synthetic-crm\n    provider: openapi\n    spec: memory/crm.json\n'), 'memory/crm.json'],
  ["an extension's pi path", (root) => section(root, 'extensions', '  audit:\n    pi: memory/ext.ts\n'), 'memory/ext.ts'],
  ["an extension's pi source (the map form)", (root) => section(root, 'extensions', '  bundle:\n    pi:\n      source: apps/site/ext\n'), 'apps/site/ext'],
  ["an eval suite's config", (root) => section(root, 'evals', '  nightly:\n    config: memory/job.yaml\n'), 'memory/job.yaml'],
  ["an eval suite's tasks", (root) => section(root, 'evals', '  inline:\n    tasks: memory/tasks\n'), 'memory/tasks'],
];
/** The content files {@link KEY_CASES} name, beside CONTENT. */
const KEY_CONTENT: Record<string, string> = {
  'memory/extra.yaml': 'agents:\n  extra:\n    description: Synthetic.\n    prompt: You are extra.\n    tools: "*"\n    kortix_permissions: [project.read]\n    connectors: []\n    secrets: []\n',
  'apps/site/x.ts': 'export default async function lookup() {\n  return "synthetic";\n}\n',
  'memory/base.containerfile': 'FROM ubuntu:24.04\n',
  'memory/crm.json': '{"openapi":"3.0.0","info":{"title":"synthetic","version":"1"},"paths":{}}\n',
  'memory/ext.ts': 'export default function synthetic() {}\n',
  'apps/site/ext/index.ts': 'export default function synthetic() {}\n',
  // The job file names a config folder: a job file that names content is a nested case (the A4.9 describe below).
  'memory/job.yaml': 'tasks:\n  - path: evals/tasks\n',
  'memory/tasks/one/task.toml': 'version = "1.0"\n',
};
/** The root with every case of {@link KEY_CASES} applied. */
const everyKeyRoot = (root: string) => KEY_CASES.reduce((text, [, edit]) => edit(text), root);
const rootChange = (w: Workspace, content: string, message: string) =>
  call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: fx.headOf(w), message, files: [{ path: 'kortix.yaml', content }], removes: [] });

describe('AD49 covers every key the manifest names a file or folder with', () => {
  test.each(KEY_CASES)("after the switch, a change that points %s at workspace content: 400 config_path_invalid naming it, nothing saved", async (_key, edit, path) => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT, ...KEY_CONTENT });
    const head = fx.headOf(w);
    const root = fx.fileAtHead(w, 'kortix.yaml')!;
    const r = await rootChange(w, edit(root), 'synthetic: name content');
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_invalid', [path]]);
    expect(String(r.body.error)).toContain('workspace content');
    expect([fx.headOf(w), fx.fileAtHead(w, 'kortix.yaml')]).toEqual([head, root]);
  });

  test('a head that names content with every key before the rule keeps it: an edit of another file saves (200)', async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT, ...KEY_CONTENT });
    const id = world.fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, { 'kortix.yaml': everyKeyRoot(fx.fileAtHead(w, 'kortix.yaml')!) });
    await db.update(configVolumes).set({ headVersionId: id }).where(eq(configVolumes.projectId, w.projectId));
    const edit = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: fx.headOf(w), message: 'synthetic: edit the skill', files: [{ path: 'skills/triage/SKILL.md', content: skillMd('triage').replace('synthetic', 'edited') }], removes: [],
    });
    expect([edit.status, edit.body.status, edit.body.code ?? null]).toEqual([200, 'applied', null]);
  });

  test('flag off: the change that names content with every key is applied (200), and the head keeps it', async () => {
    const files = { ...CONFIG, ...CONTENT, ...KEY_CONTENT };
    const w = await fx.workspace('on', { main: files, volume: files });
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, change_request_automerge: true } } }).where(eq(projects.projectId, w.projectId));
    const root = everyKeyRoot(fx.fileAtHead(w, 'kortix.yaml')!);
    const r = await rootChange(w, root, 'synthetic: name content');
    expect([r.status, r.body.status ?? null, r.body.code ?? null]).toEqual([200, 'applied', null]);
    expect(fx.fileAtHead(w, 'kortix.yaml')).toBe(root);
  });
});

describe('AD49 compares declarations, not paths: a new reader of declared content is refused', () => {
  /** A seeded workspace whose head declares CONTENT (agent `secret` reads memory/secret.md), landed by another writer. */
  async function declared() {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT });
    await landDeclarations(w);
    return w;
  }

  test('a second agent whose prompt_file is memory/secret.md, which agent secret declares: 400 config_path_invalid naming it, nothing saved', async () => {
    const w = await declared();
    const head = fx.headOf(w);
    const r = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: head, message: 'synthetic: a second reader', files: [{ path: 'agents/second.yaml', content: promptAgent('second', 'memory/secret.md') }], removes: [],
    });
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_invalid', ['memory/secret.md']]);
    expect([fx.headOf(w), fx.fileAtHead(w, 'agents/second.yaml')]).toEqual([head, null]);
  });

  test('a command whose prompt_file is memory/secret.md: 400 config_path_invalid naming it, nothing saved', async () => {
    const w = await declared();
    const head = fx.headOf(w);
    const root = fx.fileAtHead(w, 'kortix.yaml')!;
    const r = await rootChange(w, `${root}commands:\n  ship:\n    description: Synthetic.\n    prompt_file: memory/secret.md\n`, 'synthetic: a command reads it');
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_invalid', ['memory/secret.md']]);
    expect(fx.headOf(w)).toBe(head);
  });

  test("the declaring agent's own file, edited with its prompt_file kept: 200 applied", async () => {
    const w = await declared();
    const r = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: fx.headOf(w), message: 'synthetic: edit secret', files: [{ path: 'agents/secret.yaml', content: promptAgent('secret', 'memory/secret.md').replace('Synthetic.', 'Edited.') }], removes: [],
    });
    expect([r.status, r.body.status, r.body.code ?? null]).toEqual([200, 'applied', null]);
    expect(fx.fileAtHead(w, 'agents/secret.yaml')).toContain('description: Edited.');
  });
});

/** A program agent in its own file: its `run` command. */
const programAgent = (name: string, run: string) =>
  `agents:\n  ${name}:\n    description: Synthetic.\n    run: ${run}\n    kortix_permissions: [project.read]\n    connectors: []\n    secrets: []\n`;
/** A Postman index (`.postman/api`) and its entity, whose OpenAPI definition is `file`. */
const POSTMAN_INDEX = 'apis[] = {"apiId":"a1"}\n';
const postmanEntity = (file: string) => `[config.relations.apiDefinition]\nfiles[] = {"path":"${file}"}\n\n[config.relations.apiDefinition.metaData]\ntype = openapi:3\nrootFiles[] = ${file}\n`;
/** The volume files the nested cases read at the base: a Postman index whose definition is content, and content. */
const NESTED_BASE: Record<string, string> = {
  '.postman/api': POSTMAN_INDEX,
  '.postman/api_a1': postmanEntity('memory/api.yaml'),
  'memory/api.yaml': 'openapi: 3.0.0\ninfo: {title: synthetic, version: "1"}\npaths: {}\n',
  'memory/helper.ts': 'export const helper = 1;\n',
  'memory/run.sh': 'echo synthetic\n',
  'memory/tasks/one/task.toml': 'version = "1.0"\n',
};

/** One change per field a config file names a path with (A4.9), each naming content; the content path. */
const NESTED_CASES: Array<[field: string, change: (root: string) => Record<string, string>, path: string]> = [
  ["an eval suite's job file", (root) => ({ 'kortix.yaml': section(root, 'evals', '  nightly:\n    config: evals/job.yaml\n'), 'evals/job.yaml': 'tasks:\n  - memory/tasks\n' }), 'memory/tasks'],
  ["a Postman spec's definition file", (root) => inOwnFile(root, 'connectors', 'synthetic-pm', '  - slug: synthetic-pm\n    provider: postman\n    spec: .postman/api\n'), 'memory/api.yaml'],
  ["a tool module's import", (root) => ({ 'kortix.yaml': section(root, 'tools', '  lookup: tools/lookup.ts\n'), 'tools/lookup.ts': "import { helper } from '../memory/helper.ts';\nexport default async function lookup() {\n  return helper;\n}\n" }), 'memory/helper.ts'],
];
const changeOf = (w: Workspace, files: Record<string, string>, message: string) =>
  call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: fx.headOf(w), message, files: Object.entries(files).map(([path, content]) => ({ path, content })), removes: [] });
/** A change that only removes `removes`. */
const removeOf = (w: Workspace, removes: string[], message: string) => call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: fx.headOf(w), message, files: [], removes });

describe('AD49 inside the files the config names (A4.9)', () => {
  test.each(NESTED_CASES)('after the switch, a change that points %s at workspace content: 400 config_path_invalid naming it, nothing saved', async (_field, change, path) => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT, ...NESTED_BASE });
    const head = fx.headOf(w);
    const r = await changeOf(w, change(fx.fileAtHead(w, 'kortix.yaml')!), 'synthetic: name content inside');
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_invalid', [path]]);
    expect(String(r.body.error)).toContain('workspace content');
    expect(fx.headOf(w)).toBe(head);
  });

  test('the same fields naming config paths: saved (200)', async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT, ...NESTED_BASE, 'tools/helper.ts': 'export const helper = 1;\n' });
    const root = fx.fileAtHead(w, 'kortix.yaml')!;
    const r = await changeOf(w, {
      ...inOwnFile(section(root, 'evals', '  nightly:\n    config: evals/job.yaml\n'), 'tools', 'lookup', '  lookup: tools/lookup.ts\n'),
      'tools/lookup.ts': "import { helper } from './helper.ts';\nexport default async function lookup() {\n  return helper;\n}\n",
      'evals/job.yaml': 'tasks:\n  - evals/tasks\n',
    }, 'synthetic: name config inside');
    expect([r.status, r.body.status, r.body.code ?? null]).toEqual([200, 'applied', null]);
  });

  test('a head that names content inside its files before the rule keeps it: an edit of the tool that keeps its import saves, and an edit of another file saves', async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT, ...NESTED_BASE });
    const root = fx.fileAtHead(w, 'kortix.yaml')!;
    const nested = NESTED_CASES.reduce<Record<string, string>>((files, [, change]) => ({ ...files, ...change(files['kortix.yaml'] ?? root) }), {});
    const id = world.fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, nested);
    await db.update(configVolumes).set({ headVersionId: id }).where(eq(configVolumes.projectId, w.projectId));
    const tool = await changeOf(w, { 'tools/lookup.ts': `${nested['tools/lookup.ts']}// Edited.\n` }, 'synthetic: edit the tool');
    expect([tool.status, tool.body.status, tool.body.code ?? null]).toEqual([200, 'applied', null]);
    const skill = await changeOf(w, { 'skills/triage/SKILL.md': skillMd('triage').replace('synthetic', 'edited') }, 'synthetic: edit the skill');
    expect([skill.status, skill.body.status, skill.body.code ?? null]).toEqual([200, 'applied', null]);
  });

  test('flag off: every nested case is applied (200)', async () => {
    const files = { ...CONFIG, ...CONTENT, ...NESTED_BASE };
    const w = await fx.workspace('on', { main: files, volume: files });
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, change_request_automerge: true } } }).where(eq(projects.projectId, w.projectId));
    for (const [field, change] of NESTED_CASES) {
      const r = await changeOf(w, change(fx.fileAtHead(w, 'kortix.yaml')!), `synthetic: ${field}`);
      expect([field, r.status, r.body.code ?? null]).toEqual([field, 200, null]);
    }
  });
});

describe('the switch refuses only a real declaration of content, naming each path and field (A4.9)', () => {
  /** A flag-off workspace with `files` on git and its volume, ready for the switch. */
  async function beforeSwitch(files: Record<string, string>) {
    const w = await fx.workspace('on', { main: files, volume: files });
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, change_request_automerge: true } } }).where(eq(projects.projectId, w.projectId));
    return w;
  }

  // The switch refused only agent prompt_files before A4.9 (PR #14423): a skill and a tool's import passed. A command's text is no declaration (AD54).
  test('a head that declares a skill under memory/, whose tool imports memory/ and whose program agent runs a script under /drives: 400 config_path_invalid naming the skill and the import with their fields, not the command; the flag stays off', async () => {
    const root = section(section(CONFIG['kortix.yaml']!, 'tools', '  lookup: tools/lookup.ts\n'), 'skills', '  vault: memory/skills/vault\n');
    const w = await beforeSwitch({
      ...CONFIG,
      ...CONTENT,
      ...NESTED_BASE,
      'kortix.yaml': root,
      'tools/lookup.ts': "import { helper } from '../memory/helper.ts';\nexport default helper;\n",
      'agents/prog.yaml': programAgent('prog', 'bash /drives/team/run.sh'),
    });
    const r = await world.operatorPut(w.projectId, 'path_access', true);
    expect([r.status, r.body.code, r.body.paths, r.body.declarations]).toEqual([
      400,
      'config_path_invalid',
      ['memory/helper.ts', 'memory/skills/vault'],
      [
        { path: 'memory/helper.ts', key: 'tools.lookup.imports' },
        { path: 'memory/skills/vault', key: 'skills.vault' },
      ],
    ]);
    expect(String(r.body.error)).toContain('memory/helper.ts (tools.lookup.imports)');
    const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, w.projectId));
    expect((row!.metadata as { experimental?: Record<string, unknown> }).experimental?.path_access ?? null).toBeNull();
  });

  test('a save that declares content after the switch checked the head and before the flag write: 409 agent_split_head_moved, the flag stays off; on again refuses the declaration', async () => {
    const w = await beforeSwitch({ ...CONFIG, ...CONTENT });
    const seeding = await import('../projects/path-access-seed');
    const original = seeding.seedPathAccess;
    const root = () => fx.fileAtHead(w, 'kortix.yaml')!;
    const seed = spyOn(seeding, 'seedPathAccess').mockImplementationOnce(async (...args) => {
      const saved = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
        base: fx.headOf(w),
        message: 'synthetic: declared during the switch',
        files: [{ path: 'kortix.yaml', content: section(root(), 'skills', '  vault: memory/skills/vault\n') }],
        removes: [],
      });
      expect([saved.status, saved.body.status]).toEqual([200, 'applied']);
      return original(...args);
    });
    const stored = async () => ((await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, w.projectId)))[0]!.metadata as { experimental?: Record<string, unknown> }).experimental?.path_access ?? null;
    try {
      const moved = await world.operatorPut(w.projectId, 'path_access', true);
      expect([moved.status, moved.body.code, await stored()]).toEqual([409, 'agent_split_head_moved', null]);
    } finally {
      seed.mockRestore();
    }
    const again = await world.operatorPut(w.projectId, 'path_access', true);
    expect([again.status, again.body.code, again.body.paths, await stored()]).toEqual([400, 'config_path_invalid', ['memory/skills/vault'], null]);
  });

  test('the check cannot read the manifest in time, and the next read of it answers: 503 config_volume_unavailable, nothing saved, the flag stays off; on again refuses the declaration', async () => {
    const w = await beforeSwitch({ ...CONFIG, ...CONTENT, 'kortix.yaml': section(CONFIG['kortix.yaml']!, 'skills', '  vault: memory/skills/vault\n') });
    const before = fx.headOf(w);
    const source = await import('../projects/config-source');
    const { ConfigReadDeadlineError } = await import('../projects/config-source/volume');
    const readerAt = source.configReaderAt;
    let late = 0;
    const slow = spyOn(source, 'configReaderAt').mockImplementation(async (...args) => {
      const reader = await readerAt(...args);
      const read = reader.readManifestFile.bind(reader);
      return Object.assign(Object.create(reader), {
        readManifestFile: async (...asked: Parameters<typeof read>) => {
          // The check's read alone, once: the split reads with `strictRef`.
          if (!asked[0]?.strictRef && late++ === 0) throw new ConfigReadDeadlineError(w.projectId, before, 30_000);
          return read(...asked);
        },
      });
    });
    const stored = async () => ((await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, w.projectId)))[0]!.metadata as { experimental?: Record<string, unknown> }).experimental?.path_access ?? null;
    try {
      const r = await world.operatorPut(w.projectId, 'path_access', true);
      expect([r.status, r.body.code, late, fx.headOf(w), await stored()]).toEqual([503, 'config_volume_unavailable', 1, before, null]);
    } finally {
      slow.mockRestore();
    }
    const again = await world.operatorPut(w.projectId, 'path_access', true);
    expect([again.status, again.body.code, again.body.paths]).toEqual([400, 'config_path_invalid', ['memory/skills/vault']]);
  });

  test('a head with workspace content on its volume that no field names, and fields that name config paths: the switch passes (200)', async () => {
    const root = section(section(CONFIG['kortix.yaml']!, 'tools', '  lookup: tools/lookup.ts\n'), 'evals', '  nightly:\n    config: evals/job.yaml\n');
    const w = await beforeSwitch({
      ...CONFIG,
      ...CONTENT,
      ...NESTED_BASE,
      'kortix.yaml': root,
      'tools/lookup.ts': "import { helper } from './helper.ts';\nexport default helper;\n",
      'tools/helper.ts': 'export const helper = 1;\n',
      'evals/job.yaml': 'tasks:\n  - evals/tasks\n',
      'agents/prog.yaml': programAgent('prog', 'bash scripts/run.sh'),
    });
    const r = await world.operatorPut(w.projectId, 'path_access', true);
    expect([r.status, r.body.enabled, r.body.code ?? null]).toEqual([200, true, null]);
  });
});

describe('the text of a command the config runs is no boundary (decision AD54)', () => {
  /** The root with one environment whose one setup step is `command`. */
  const setupStep = (root: string, command: string) => inOwnFile(root, 'environments', 'base', `  base:\n    image: ubuntu:24.04\n    setup:\n      - ${JSON.stringify(command)}\n`);

  test.each([
    ["a program agent's run", () => ({ 'agents/prog.yaml': programAgent('prog', 'bash memory/run.sh') })],
    ["an environment's setup step", (root: string) => setupStep(root, 'cd /drives/team && bash -c "cat $PWD/memory/run.sh"')],
  ] as Array<[string, (root: string) => Record<string, string>]>)('after the switch, %s that names workspace content saves (200): the box runs it under its own view', async (_field, change) => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT, ...NESTED_BASE });
    const r = await changeOf(w, change(fx.fileAtHead(w, 'kortix.yaml')!), 'synthetic: a command names content');
    expect([r.status, r.body.status, r.body.code ?? null]).toEqual([200, 'applied', null]);
  });
});

/** A chain of `count` tool modules, `tools/m000.ts` → `tools/m001.ts` → …, the last importing nothing; the root names the first. */
function moduleChain(root: string, count: number): Record<string, string> {
  const name = (i: number) => `m${String(i).padStart(3, '0')}`;
  const files: Record<string, string> = { 'kortix.yaml': section(root, 'tools', '  chain: tools/m000.ts\n') };
  for (let i = 0; i < count; i++) files[`tools/${name(i)}.ts`] = i + 1 < count ? `import './${name(i + 1)}.ts';\n` : 'export default 1;\n';
  return files;
}
const IMPORTS_CONTENT = "import { helper } from '../memory/helper.ts';\nexport default helper;\n";

describe('the nested check fails closed past its module bound (A4.9 round 2)', () => {
  /** A seeded workspace whose head holds a chain of `count` tool modules. */
  async function withChain(count: number) {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT, ...NESTED_BASE });
    const id = world.fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, moduleChain(fx.fileAtHead(w, 'kortix.yaml')!, count));
    await db.update(configVolumes).set({ headVersionId: id }).where(eq(configVolumes.projectId, w.projectId));
    return w;
  }

  test('500 modules: all are checked; the last one importing memory/ answers 400 config_path_invalid naming it', async () => {
    const w = await withChain(500);
    const head = fx.headOf(w);
    const r = await changeOf(w, { 'tools/m499.ts': IMPORTS_CONTENT }, 'synthetic: the last module imports content');
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_invalid', ['memory/helper.ts']]);
    expect(fx.headOf(w)).toBe(head);
  });

  // Round 6: every change re-runs the walk, so a version past the bound saves only a change that brings it under.
  test('501 modules: 400 config_path_check_too_large naming the bound and the first module not checked, nothing saved, for a module change and a skill change alike; a change that removes the 501st module saves', async () => {
    const w = await withChain(501);
    const head = fx.headOf(w);
    const r = await changeOf(w, { 'tools/m500.ts': IMPORTS_CONTENT }, 'synthetic: the 501st module imports content');
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_check_too_large', ['tools/m500.ts']]);
    expect(String(r.body.error)).toContain('at most 500 modules');
    expect(String(r.body.error)).toContain('tools/m500.ts');
    expect(fx.headOf(w)).toBe(head);
    const skill = await changeOf(w, { 'skills/triage/SKILL.md': skillMd('triage').replace('synthetic', 'edited') }, 'synthetic: edit the skill');
    expect([skill.status, skill.body.code, skill.body.paths]).toEqual([400, 'config_path_check_too_large', ['tools/m500.ts']]);
    expect(fx.headOf(w)).toBe(head);
    const removed = await removeOf(w, ['tools/m500.ts'], 'synthetic: back under the bound');
    expect([removed.status, removed.body.status, removed.body.code ?? null]).toEqual([200, 'applied', null]);
  });

  test('the switch on a head with 501 modules: 400 config_path_check_too_large; the flag stays off', async () => {
    const files = { ...CONFIG, ...CONTENT, ...NESTED_BASE, ...moduleChain(CONFIG['kortix.yaml']!, 501) };
    const w = await fx.workspace('on', { main: files, volume: files });
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, change_request_automerge: true }, ...FOLDER_MADE } }).where(eq(projects.projectId, w.projectId));
    const r = await world.operatorPut(w.projectId, 'path_access', true);
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_check_too_large', ['tools/m500.ts']]);
    expect(String(r.body.error)).toContain('at most 500 modules');
    const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, w.projectId));
    expect((row!.metadata as { experimental?: Record<string, unknown> }).experimental?.path_access ?? null).toBeNull();
  });
});

describe('Strix rounds 3 and 4 on the AD49 module checks (A4.9)', () => {
  test('a tool whose import chain passes an extensionless module that imports memory/: 400 config_path_invalid naming it', async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT, ...NESTED_BASE });
    const r = await changeOf(
      w,
      {
        'kortix.yaml': section(fx.fileAtHead(w, 'kortix.yaml')!, 'tools', '  lookup: tools/lookup.ts\n'),
        'tools/lookup.ts': "import './bin/helper';\nexport default 1;\n",
        'tools/bin/helper': "import '../../memory/helper.ts';\n",
      },
      'synthetic: an extensionless helper',
    );
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_invalid', ['memory/helper.ts']]);
  });

  test('an eval config the volume holds over 5 MiB: 400 config_path_check_too_large naming it and the bound, unread, nothing saved', async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT, ...NESTED_BASE, 'evals/big.yaml': `tasks:\n  - evals/tasks\n# ${'x'.repeat(6 * 1024 * 1024)}\n` });
    const head = fx.headOf(w);
    const r = await changeOf(w, { 'kortix.yaml': section(fx.fileAtHead(w, 'kortix.yaml')!, 'evals', '  nightly:\n    config: evals/big.yaml\n') }, 'synthetic: a large eval config');
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_check_too_large', ['evals/big.yaml']]);
    expect(String(r.body.error)).toContain('5,242,880 bytes');
    expect(fx.headOf(w)).toBe(head);
  });

  test("round 4: an un-imported module in a tool's folder that imports memory/: 400 config_path_invalid naming it; one beside that folder saves", async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT, ...NESTED_BASE });
    const head = fx.headOf(w);
    const root = section(fx.fileAtHead(w, 'kortix.yaml')!, 'tools', '  lookup: tools/lookup/index.ts\n');
    const refused = await changeOf(
      w,
      { 'kortix.yaml': root, 'tools/lookup/index.ts': 'export default 1;\n', 'tools/lookup/helper.ts': "import '../../memory/helper.ts';\n" },
      'synthetic: a helper in the tool folder',
    );
    expect([refused.status, refused.body.code, refused.body.paths]).toEqual([400, 'config_path_invalid', ['memory/helper.ts']]);
    expect(fx.headOf(w)).toBe(head);
    const saved = await changeOf(
      w,
      // The tool in its own file (AD91), as a save asks with path_access on.
      { ...inOwnFile(fx.fileAtHead(w, 'kortix.yaml')!, 'tools', 'lookup', '  lookup: tools/lookup/index.ts\n'), 'tools/lookup/index.ts': 'export default 1;\n', 'tools/other.ts': "import '../memory/helper.ts';\n" },
      'synthetic: a helper beside the tool folder',
    );
    expect([saved.status, saved.body.status, saved.body.code ?? null]).toEqual([200, 'applied', null]);
  });

  test('a tool module over 512 KiB: 400 config_path_check_too_large naming it and the bound, nothing saved', async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT, ...NESTED_BASE });
    const head = fx.headOf(w);
    const r = await changeOf(
      w,
      {
        'kortix.yaml': section(fx.fileAtHead(w, 'kortix.yaml')!, 'tools', '  lookup: tools/lookup.ts\n'),
        'tools/lookup.ts': "import './big.ts';\nexport default 1;\n",
        'tools/big.ts': `// ${'x'.repeat(600 * 1024)}\nexport const big = 1;\n`,
      },
      'synthetic: a large module',
    );
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_check_too_large', ['tools/big.ts']]);
    expect(String(r.body.error)).toContain('524,288 bytes');
    expect(fx.headOf(w)).toBe(head);
  });
});

describe('a listing the check cannot read fails the save and the switch closed (A4.9 round 5)', () => {
  /** A module outside the tool's folder that imports workspace content: the walk reaches it only through the listing of `lib/real`. */
  const REAL = { 'lib/real/helper.ts': "import '../../memory/helper.ts';\n" };
  /** The root with tool `lookup` and its module importing each of `imports`. */
  const toolImporting = (root: string, imports: string[]) => ({
    'kortix.yaml': section(root, 'tools', '  lookup: tools/lookup/index.ts\n'),
    'tools/lookup/index.ts': `${imports.map((specifier) => `import '${specifier}';`).join('\n')}\nexport default 1;\n`,
  });

  test('Platinum fails the listing on the import path: the save fails and saves nothing; with the listing back, 400 config_path_invalid names the content', async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT, ...NESTED_BASE, ...REAL });
    const head = fx.headOf(w);
    const change = toolImporting(fx.fileAtHead(w, 'kortix.yaml')!, ['../../lib/real/helper.ts']);
    world.fake.inject(/^list \/lib\/real$/, 503, 'unavailable', 99);
    const failed = await changeOf(w, change, 'synthetic: the listing fails').finally(() => world.fake.clearFaults());
    expect([failed.status, failed.body.status ?? null, failed.body.code ?? null]).toEqual([503, null, 'config_volume_unavailable']);
    expect(fx.headOf(w)).toBe(head);
    const refused = await changeOf(w, change, 'synthetic: the listing answers');
    expect([refused.status, refused.body.code, refused.body.paths]).toEqual([400, 'config_path_invalid', ['memory/helper.ts']]);
    expect(fx.headOf(w)).toBe(head);
  });

  test("imports that spend the compile's listing pages before the import of content: 400 config_change_too_large, nothing saved", async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT, ...NESTED_BASE, ...REAL });
    const head = fx.headOf(w);
    const spend = Array.from({ length: 450 }, (_, i) => `../../lib/d${String(i).padStart(3, '0')}/x.ts`);
    const r = await changeOf(w, toolImporting(fx.fileAtHead(w, 'kortix.yaml')!, [...spend, '../../lib/real/helper.ts']), 'synthetic: spend the pages');
    expect([r.status, r.body.code]).toEqual([400, 'config_change_too_large']);
    expect(String(r.body.error)).toContain('pages');
    expect(fx.headOf(w)).toBe(head);
  });

  test('the switch on a head Platinum fails to list: the switch fails, the flag stays off', async () => {
    const files = { ...CONFIG, ...CONTENT, ...NESTED_BASE, ...REAL, ...toolImporting(CONFIG['kortix.yaml']!, ['../../lib/real/helper.ts']) };
    const w = await fx.workspace('on', { main: files, volume: files });
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, change_request_automerge: true }, ...FOLDER_MADE } }).where(eq(projects.projectId, w.projectId));
    // The plan of the switch lists the whole tree before the walk: a fault on one folder would not reach it.
    world.fake.inject(/^list /, 503, 'unavailable', 99);
    const r = await world.operatorPut(w.projectId, 'path_access', true).finally(() => world.fake.clearFaults());
    expect([r.status, r.body.enabled ?? null, r.body.code ?? null]).toEqual([503, null, 'unavailable']);
    const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, w.projectId));
    expect((row!.metadata as { experimental?: Record<string, unknown> }).experimental?.path_access ?? null).toBeNull();
  });
});

describe('A4.9 round 6: every change re-runs the walk, and the switch reads each path as the save does', () => {
  /** The root with tool `lookup`, whose module imports `./notes.md`: a data file the walk parses for imports. */
  const DATA_FILE_HEAD = {
    'kortix.yaml': section(CONFIG['kortix.yaml']!, 'tools', '  lookup: tools/lookup.ts\n'),
    'tools/lookup.ts': "import './notes.md';\nexport default 1;\n",
    'tools/notes.md': '# Notes\n',
  };

  test('a change that writes only a data file a tool imports (tools/notes.md) so it imports memory/: 400 config_path_invalid naming it, nothing saved', async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT, ...NESTED_BASE, ...DATA_FILE_HEAD });
    const head = fx.headOf(w);
    const r = await changeOf(w, { 'tools/notes.md': "import '../memory/helper.ts';\n" }, 'synthetic: the data file imports content');
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_invalid', ['memory/helper.ts']]);
    expect(fx.headOf(w)).toBe(head);
    const config = await changeOf(w, { 'tools/notes.md': "import './more.md';\n" }, 'synthetic: the data file imports config');
    expect([config.status, config.body.status, config.body.code ?? null]).toEqual([200, 'applied', null]);
  });

  // `import './data'` takes `data.json` before `data/index.ts` (Bun's order, import-resolution.ts): a removed JSON file changes what the walk parses.
  test('a change that only removes a JSON file a pi package imports, so the import resolves to a module that imports memory/: 400 config_path_invalid naming it, nothing saved', async () => {
    const w = await workspaceAt('seeded', {
      ...CONFIG,
      ...CONTENT,
      ...NESTED_BASE,
      'kortix.yaml': section(CONFIG['kortix.yaml']!, 'extensions', '  audit:\n    pi: tools/pkg/main.ts\n'),
      'tools/pkg/main.ts': "import data from './data';\nexport default function () {\n  return data;\n}\n",
      'tools/pkg/data.json': '{}\n',
      'tools/pkg/data/index.ts': "import { helper } from '../../../memory/helper.ts';\nexport default helper;\n",
    });
    const head = fx.headOf(w);
    const r = await removeOf(w, ['tools/pkg/data.json'], 'synthetic: remove the JSON file');
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_invalid', ['memory/helper.ts']]);
    expect(fx.headOf(w)).toBe(head);
  });

  test('the switch on a head whose pi package source is memory#x: 400 config_path_invalid naming the value and its key, as a save names it; the flag stays off', async () => {
    const files = { ...CONFIG, ...CONTENT, ...NESTED_BASE, 'kortix.yaml': section(CONFIG['kortix.yaml']!, 'extensions', '  pkg:\n    pi: memory#x\n') };
    const w = await fx.workspace('on', { main: files, volume: files });
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, change_request_automerge: true } } }).where(eq(projects.projectId, w.projectId));
    const r = await world.operatorPut(w.projectId, 'path_access', true);
    expect([r.status, r.body.code, r.body.paths, r.body.declarations]).toEqual([400, 'config_path_invalid', ['memory#x'], [{ path: 'memory#x', key: 'extensions.pkg.pi' }]]);
    expect(String(r.body.error)).toContain('no "?" or "#"');
    const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, w.projectId));
    expect((row!.metadata as { experimental?: Record<string, unknown> }).experimental?.path_access ?? null).toBeNull();
  });

  test('a save that adds the same source after the switch: 400 config_path_invalid naming the value', async () => {
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT, ...NESTED_BASE });
    const r = await changeOf(w, { 'kortix.yaml': section(fx.fileAtHead(w, 'kortix.yaml')!, 'extensions', '  pkg:\n    pi: memory#x\n') }, 'synthetic: a misspelled source');
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_invalid', ['memory#x']]);
  });
});
