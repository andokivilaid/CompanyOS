/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream, Platinum faked at `fetch`): on a workspace served from its config
 * volume, a read at a version (`vc_…`) hides an agent's or a skill's files at
 * the paths the manifest of that version names, as a git read at a commit does.
 *
 * Version V1 holds the `writer` agent's prompt at `prompts/writer.md` and the
 * `notes` skill at `lib/skills/notes/`; V2 moves them to `agents/writer.md`
 * and `skills/notes/`. The head config names the V2 paths only. Every member
 * is manager tier. One member (IN) is granted both, so IAM lets IN use every
 * agent and skill; another (OUT) is scoped out of both.
 * - `files/content`, `files/raw`, `files` and `files/search` at V1 leave out,
 *   or answer as missing, the V1 paths.
 * - V10 holds V2's files, and its manifest is not YAML. `files/content` at
 *   V10 answers the V2 paths as missing: V2, the newest earlier version whose
 *   root is YAML, names them, as the head config reads a head that is not YAML.
 * - A version whose manifest cannot be read whole fails closed: OUT reads
 *   only `kortix.yaml` there; IN and the owner read every file. V4 and V5
 *   hold V1's files, and their manifest also imports a file: V4 does not hold
 *   it, V5 holds it as text that is not YAML. V6 holds V1's files, and its
 *   manifest is not YAML: it reads as V5, whose imports fail. V7 holds V1's
 *   files; its root names only `editor` and imports `shared/team.yaml`, which
 *   declares `writer` and `notes` at the V1 paths. V8 does not hold the
 *   imported file, V9 holds it as text that is not YAML: V7, whose imports
 *   resolve, does not decide them.
 * - V11 holds a legacy `kortix.toml` that declares `editor` alone, and
 *   `writer`'s prompt only in the OpenCode agents folder: `files/content` at
 *   V11 answers the folder file the conversion read the prompt from as
 *   missing, as a git read at a commit does.
 * - V12 holds a `kortix_version: 2` root that names its OpenCode folder
 *   (`custom/oc`, which the head does not name) and declares `writer`, and a
 *   prompt file of `writer` in that folder, which the conversion does not
 *   read. V13 holds V12's files, and its root is not YAML: it reads as V12.
 *   `files/content` at V12 and at V13 answers the folder file as missing.
 * - `commits/:sha`, `commits/:sha/diff` (V2 against V1) and `version-diff`
 *   leave out the V1 paths, which V2 deletes.
 * - `files/archive` at V1 refuses (403) a folder that holds the V1 paths, as
 *   the git archive refuses one: a zip cannot leave a file out.
 * - A read with no `ref` serves the volume head (V3, where `writer`'s prompt
 *   moved to `private/writer.md`, a path the git branch never names): it hides
 *   the paths the V3 manifest names.
 * - The in-scope member and the owner see every file.
 * - The owner's and IN's reads load no config and read no parent version.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { eq, sql } = await import('drizzle-orm');
const { accountMembers, projectMembers, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { upsertResourceGrant } = await import('../iam/resource-grants');
const { insertIntoView } = await import('./helpers/compat-views');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const configSummary = await import('../projects/config-summary/service');
const resourceConfigAt = await import('../projects/lib/resource-config-at');
const volumeFiles = await import('../projects/lib/config-volume-files');

const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const V1 = V(1);
const V2 = V(2);
const skillFile = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\nBody.\n`;
const OLD_PROMPT = 'You write. Old private prompt.\n';
const NOTES = skillFile('notes', 'Keep private notes.');
const V1_FILES = {
  'kortix.yaml': 'default_agent: editor\nagents:\n  writer:\n    prompt_file: prompts/writer.md\n  editor:\n    prompt_file: agents/editor.md\nskills:\n  notes: lib/skills/notes\n',
  'prompts/writer.md': OLD_PROMPT,
  'agents/editor.md': 'You edit.\n',
  'lib/skills/notes/SKILL.md': NOTES,
  'docs/guide.md': 'A guide.\n',
};
const V2_FILES = {
  'kortix.yaml': 'default_agent: editor\nagents:\n  writer:\n    prompt_file: agents/writer.md\n  editor:\n    prompt_file: agents/editor.md\nskills:\n  notes: skills/notes\n',
  'agents/writer.md': 'You write. New private prompt.\n',
  'agents/editor.md': 'You edit.\n',
  'skills/notes/SKILL.md': NOTES,
  'docs/guide.md': 'A guide.\nA new line.\n',
};
const V3 = V(3);
/** The volume head: `writer`'s prompt moves to a path only this version's manifest names. */
const V3_FILES = {
  ...Object.fromEntries(Object.entries(V2_FILES).filter(([path]) => path !== 'agents/writer.md')),
  'kortix.yaml': V2_FILES['kortix.yaml'].replace('prompt_file: agents/writer.md', 'prompt_file: private/writer.md'),
  'private/writer.md': 'You write. Head private prompt.\n',
};
/** The files of V1 that only the V1 manifest names as `writer`'s and `notes`'s. */
const OLD_PATHS = ['lib/skills/notes/SKILL.md', 'prompts/writer.md'];
/** V1's files, with a manifest that also imports a file this version does not hold. */
const V4 = V(4);
const V4_FILES = { ...V1_FILES, 'kortix.yaml': `${V1_FILES['kortix.yaml']}imports:\n  - shared/team.yaml\n` };
/** V4's files, with the imported file present and not YAML. */
const V5 = V(5);
const V5_FILES = { ...V4_FILES, 'shared/team.yaml': 'agents: [unclosed\n' };
/** V1's files, with a manifest that is not YAML. */
const V6 = V(6);
const V6_FILES = { ...V1_FILES, 'kortix.yaml': 'agents: [unclosed\n' };
/** V2's files, with a manifest that is not YAML. */
const V10 = V(10);
const V10_FILES = { ...V2_FILES, 'kortix.yaml': 'agents: [unclosed\n' };
/** V1's files, with a root that names only `editor` and an imported file that declares `writer` and `notes` at the V1 paths. */
const V7 = V(7);
const V7_FILES = {
  ...V1_FILES,
  'kortix.yaml': 'default_agent: editor\nagents:\n  editor:\n    prompt_file: agents/editor.md\nimports:\n  - shared/team.yaml\n',
  'shared/team.yaml': 'agents:\n  writer:\n    prompt_file: prompts/writer.md\nskills:\n  notes: lib/skills/notes\n',
};
/** V7's files without the imported file. */
const V8 = V(8);
const V8_FILES = Object.fromEntries(Object.entries(V7_FILES).filter(([path]) => path !== 'shared/team.yaml'));
/** V7's files, with the imported file as text that is not YAML. */
const V9 = V(9);
const V9_FILES = { ...V7_FILES, 'shared/team.yaml': 'agents: [unclosed\n' };
/** A legacy `kortix.toml` that declares `editor` alone: the conversion finds `writer` only in the OpenCode agents folder. */
const V11 = V(11);
const FOLDER_WRITER_PATH = 'harnesses/opencode/agents/writer.md';
const FOLDER_WRITER = '---\ndescription: Writes.\n---\nYou write. Folder prompt.\n';
const V11_FILES = {
  'kortix.toml': 'kortix_version = 1\n\n[[agents]]\nname = "editor"\n',
  'agents/editor.md': 'You edit.\n',
  [FOLDER_WRITER_PATH]: FOLDER_WRITER,
  'docs/guide.md': 'A guide.\n',
};
/** A `kortix_version: 2` root that names its OpenCode folder and declares `writer` at `agents/writer.md`: the conversion does not read the folder file. */
const V12 = V(12);
const OWN_DIR_WRITER_PATH = 'custom/oc/agents/writer.md';
const OWN_DIR_WRITER = 'You write. Prompt in its own folder.\n';
const V12_FILES = {
  'kortix.yaml': 'kortix_version: 2\nopencode:\n  config_dir: custom/oc\ndefault_agent: editor\nagents:\n  writer:\n    file: agents/writer.md\n  editor:\n    file: agents/editor.md\n',
  'agents/writer.md': 'You write. New private prompt.\n',
  'agents/editor.md': 'You edit.\n',
  [OWN_DIR_WRITER_PATH]: OWN_DIR_WRITER,
  'docs/guide.md': 'A guide.\n',
};
/** V12's files, with a root that is not YAML: it reads as V12. */
const V13 = V(13);
const V13_FILES = { ...V12_FILES, 'kortix.yaml': 'agents: [unclosed\n' };

type Who = 'OWNER' | 'IN' | 'OUT';
const fake = fakePlatinum();
const upstream = createLocalGitUpstream('agent-skill-scope-volume-reads', V2_FILES);
let projectId = '';
const secrets = {} as Record<Who, string>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-volume-reads-http');
  fake.install();
  // The head is the last version: V3.
  const w = await workspaceWithVolume(fake, 'agent-skill-scope-volume-reads', {
    [V1]: V1_FILES,
    [V2]: V2_FILES,
    [V10]: V10_FILES,
    [V4]: V4_FILES,
    [V5]: V5_FILES,
    [V6]: V6_FILES,
    [V7]: V7_FILES,
    [V8]: V8_FILES,
    [V9]: V9_FILES,
    [V11]: V11_FILES,
    [V12]: V12_FILES,
    [V13]: V13_FILES,
    [V3]: V3_FILES,
  });
  projectId = w.projectId;
  await db
    .update(projects)
    .set({ repoUrl: upstream.repoUrl, defaultBranch: 'main', manifestPath: 'kortix.yaml', metadata: { experimental: { config_volume: true } } })
    .where(eq(projects.projectId, projectId));
  const [row] = await db.select().from(projects).where(eq(projects.projectId, projectId));
  const accountId = row!.accountId;
  const users: Record<Who, string> = { OWNER: crypto.randomUUID(), IN: crypto.randomUUID(), OUT: crypto.randomUUID() };
  await insertIntoView(db, accountMembers, [
    { userId: users.OWNER, accountId, accountRole: 'owner', isSuperAdmin: false },
    { userId: users.IN, accountId, accountRole: 'member', isSuperAdmin: false },
    { userId: users.OUT, accountId, accountRole: 'member', isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, Object.values(users).map((userId) => ({ accountId, projectId, userId, projectRole: 'manager' })));
  for (const who of Object.keys(users) as Who[]) {
    secrets[who] = (await createAccountToken({ accountId, userId: users[who], projectId, name: `agent-skill-scope-volume-reads-${who}`, agentGrant: null as any })).secretKey;
  }
  for (const [resourceType, resourceId] of [['agent', 'writer'], ['skill', 'notes']] as const) {
    await upsertResourceGrant({ accountId, projectId, resourceType, resourceId, principalType: 'member', principalId: users.IN, grantedBy: users.OWNER });
  }
});

afterAll(async () => {
  fake.uninstall();
  if (projectId) {
    await db.execute(sql`delete from kortix.account_tokens where project_id = ${projectId}`);
    await db.delete(projects).where(eq(projects.projectId, projectId));
  }
  upstream.remove();
});

const as = (who: Who, path: string) => app.request(`/v1/projects/${projectId}${path}`, { headers: { Authorization: `Bearer ${secrets[who]}` } });
const jsonAs = async (who: Who, path: string) => {
  const res = await as(who, path);
  return { status: res.status, body: (await res.json()) as any };
};
const paths = (entries: Array<{ path: string }>) => entries.map((e) => e.path).sort();

/** The config at `version` cannot decide the scope: OUT gets 404 for every file of `files` but `kortix.yaml`, which OUT reads; IN, who may use every agent and skill, and the owner read every file. */
async function expectNoFile(version: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const manifest = path === 'kortix.yaml';
    const out = await jsonAs('OUT', `/files/content?path=${path}&ref=${version}`);
    expect([version, path, out.status, manifest ? out.body.content : out.body]).toEqual([version, path, manifest ? 200 : 404, manifest ? content : { error: 'File not found' }]);
    for (const who of ['IN', 'OWNER'] as const) {
      const res = await jsonAs(who, `/files/content?path=${path}&ref=${version}`);
      expect([version, path, who, res.status, res.body.content]).toEqual([version, path, who, 200, content]);
    }
  }
}

describe('reads at a config volume version', () => {
  test('files/content and files/raw at V1 answer the V1 paths of a hidden agent or skill as missing files', async () => {
    for (const path of OLD_PATHS) {
      expect([path, await jsonAs('OUT', `/files/content?path=${path}&ref=${V1}`)]).toEqual([path, { status: 404, body: { error: 'File not found' } }]);
      expect([path, (await as('OUT', `/files/raw?path=${path}&ref=${V1}`)).status]).toEqual([path, 404]);
    }
    expect((await jsonAs('OUT', `/files/content?path=docs/guide.md&ref=${V1}`)).status).toBe(200);
    for (const who of ['IN', 'OWNER'] as const) {
      expect((await jsonAs(who, `/files/content?path=prompts/writer.md&ref=${V1}`)).body.content).toBe(OLD_PROMPT);
      expect(await (await as(who, `/files/raw?path=lib/skills/notes/SKILL.md&ref=${V1}`)).text()).toBe(NOTES);
    }
  });

  test('at a version whose root is not YAML, files/content hides the paths the newest earlier version with a YAML root names', async () => {
    for (const path of ['agents/writer.md', 'skills/notes/SKILL.md']) {
      expect([path, await jsonAs('OUT', `/files/content?path=${path}&ref=${V10}`)]).toEqual([path, { status: 404, body: { error: 'File not found' } }]);
      for (const who of ['IN', 'OWNER'] as const) {
        expect([path, who, (await jsonAs(who, `/files/content?path=${path}&ref=${V10}`)).body.content]).toEqual([path, who, V10_FILES[path as keyof typeof V10_FILES]]);
      }
    }
    expect((await jsonAs('OUT', `/files/content?path=docs/guide.md&ref=${V10}`)).status).toBe(200);
  });

  test('at a version whose import is missing or not YAML, a member the scope applies to reads only the manifest', async () => {
    await expectNoFile(V4, V4_FILES);
    await expectNoFile(V5, V5_FILES);
  });

  test('at a version whose root is not YAML and reads as a version whose imports fail, a member the scope applies to reads only the manifest', async () => {
    await expectNoFile(V6, V6_FILES);
  });

  test('at a version whose imports fail after a version whose imports resolve, a member the scope applies to reads only the manifest', async () => {
    await expectNoFile(V8, V8_FILES);
    await expectNoFile(V9, V9_FILES);
  });

  test('at a version whose legacy manifest finds `writer` only in the OpenCode folder, files/content hides the folder file the conversion read the prompt from', async () => {
    const out = await jsonAs('OUT', `/files/content?path=${FOLDER_WRITER_PATH}&ref=${V11}`);
    expect([out.status, out.body]).toEqual([404, { error: 'File not found' }]);
    for (const who of ['IN', 'OWNER'] as const) {
      const res = await jsonAs(who, `/files/content?path=${FOLDER_WRITER_PATH}&ref=${V11}`);
      expect([who, res.status, res.body.content]).toEqual([who, 200, FOLDER_WRITER]);
    }
    // The config at V11 decides the scope: OUT reads its other files.
    const guide = await jsonAs('OUT', `/files/content?path=docs/guide.md&ref=${V11}`);
    expect([guide.status, guide.body.content]).toEqual([200, 'A guide.\n']);
  });

  test('at a version whose legacy manifest names its OpenCode folder, files/content hides the prompt file of `writer` there, also at a later version whose root is not YAML', async () => {
    for (const version of [V12, V13]) {
      const out = await jsonAs('OUT', `/files/content?path=${OWN_DIR_WRITER_PATH}&ref=${version}`);
      expect([version, out.status, out.body]).toEqual([version, 404, { error: 'File not found' }]);
      for (const who of ['IN', 'OWNER'] as const) {
        const res = await jsonAs(who, `/files/content?path=${OWN_DIR_WRITER_PATH}&ref=${version}`);
        expect([version, who, res.status, res.body.content]).toEqual([version, who, 200, OWN_DIR_WRITER]);
      }
      // The config at the version decides the scope: OUT reads its other files.
      expect([version, (await jsonAs('OUT', `/files/content?path=docs/guide.md&ref=${version}`)).status]).toEqual([version, 200]);
    }
  });

  test('a read with no ref hides the paths the volume head names, not the git branch', async () => {
    expect(await jsonAs('OUT', '/files/content?path=private/writer.md')).toEqual({ status: 404, body: { error: 'File not found' } });
    expect((await as('OUT', '/files/raw?path=private/writer.md')).status).toBe(404);
    expect((await jsonAs('OUT', '/files/history?path=private/writer.md')).status).toBe(404);
    expect((await jsonAs('OUT', '/commits?path=private/writer.md')).status).toBe(404);
    for (const who of ['IN', 'OWNER'] as const) {
      expect((await jsonAs(who, '/files/content?path=private/writer.md')).body.content).toBe('You write. Head private prompt.\n');
      expect((await jsonAs(who, '/files/history?path=private/writer.md')).status).toBe(200);
    }
  });

  test('files and files/search at V1 leave out the V1 paths of a hidden agent or skill', async () => {
    const out = paths((await jsonAs('OUT', `/files?ref=${V1}`)).body);
    expect(out).toEqual(['agents/editor.md', 'docs/guide.md', 'kortix.yaml']);
    expect((await jsonAs('OUT', `/files/search?q=private&content=1&ref=${V1}`)).body.results).toEqual([]);
    expect((await jsonAs('OUT', `/files/search?q=SKILL&ref=${V1}`)).body.results).toEqual([]);
    for (const who of ['IN', 'OWNER'] as const) {
      expect(paths((await jsonAs(who, `/files?ref=${V1}`)).body)).toEqual([...out, ...OLD_PATHS].sort());
      expect(paths((await jsonAs(who, `/files/search?q=private&content=1&ref=${V1}`)).body.results)).toEqual(OLD_PATHS);
    }
  });

  test('files/archive at V1 refuses a folder that holds the V1 paths of a hidden agent or skill; with no ref, a folder the volume head names', async () => {
    for (const folder of ['lib/skills/notes', 'prompts']) {
      expect([folder, (await jsonAs('OUT', `/files/archive?path=${folder}&ref=${V1}`)).status]).toEqual([folder, 403]);
    }
    expect((await jsonAs('OUT', '/files/archive?path=private')).status).toBe(403);
    const docs = await as('OUT', `/files/archive?path=docs&ref=${V1}`);
    expect(docs.status).toBe(200);
    expect(Buffer.from(await docs.arrayBuffer()).includes('guide.md')).toBe(true);
    for (const who of ['IN', 'OWNER'] as const) {
      const notes = await as(who, `/files/archive?path=lib/skills/notes&ref=${V1}`);
      expect([who, notes.status, notes.headers.get('Content-Type')]).toEqual([who, 200, 'application/zip']);
      expect(Buffer.from(await notes.arrayBuffer()).includes('SKILL.md')).toBe(true);
    }
  });

  test('a version\'s files and diff, and version-diff, leave out the files its parent version names as hidden', async () => {
    const detail = await jsonAs('OUT', `/commits/${V2}`);
    expect(detail.status).toBe(200);
    expect(paths(detail.body.files)).toEqual(['docs/guide.md', 'kortix.yaml']);
    const diff = await jsonAs('OUT', `/commits/${V2}/diff`);
    expect(diff.status).toBe(200);
    expect(diff.body.patch).toContain('+A new line.');
    expect(diff.body.patch).not.toContain('private');
    expect(await jsonAs('OUT', `/commits/${V2}/diff?path=prompts/writer.md`)).toEqual({ status: 404, body: { error: 'File not found' } });
    expect((await jsonAs('OUT', `/version-diff?from=${V2}&into=${V1}`)).body).toMatchObject({ files_changed: 2 });
    for (const who of ['IN', 'OWNER'] as const) {
      expect(paths((await jsonAs(who, `/commits/${V2}`)).body.files)).toEqual(['agents/writer.md', 'docs/guide.md', 'kortix.yaml', 'lib/skills/notes/SKILL.md', 'prompts/writer.md', 'skills/notes/SKILL.md']);
      expect((await jsonAs(who, `/commits/${V2}/diff`)).body.patch).toContain('-You write. Old private prompt.');
      expect((await jsonAs(who, `/version-diff?from=${V2}&into=${V1}`)).body).toMatchObject({ files_changed: 6 });
    }
  });
});

describe('a caller who sees every object', () => {
  test("the owner's and IN's version diff, version-diff and files/content at a version load no config and read no parent version", async () => {
    const seams = {
      headConfig: spyOn(configSummary, 'savedProjectConfig'),
      versionConfig: spyOn(resourceConfigAt, 'declaredResourcesAt'),
      parents: spyOn(volumeFiles, 'volumeVersionParent'),
    };
    const reads = async (who: Who) => {
      for (const seam of Object.values(seams)) seam.mockClear();
      for (const path of [`/commits/${V2}/diff`, `/version-diff?from=${V2}&into=${V1}`, `/files/content?path=docs/guide.md&ref=${V1}`]) {
        const res = await as(who, path);
        expect([who, path, res.status]).toEqual([who, path, 200]);
        await res.arrayBuffer();
      }
      return Object.fromEntries(Object.entries(seams).map(([name, seam]) => [name, seam.mock.calls.length > 0]));
    };
    try {
      expect(await reads('OWNER')).toEqual({ headConfig: false, versionConfig: false, parents: false });
      // IAM lets IN use every agent and skill: the scope reads no config for IN either.
      expect(await reads('IN')).toEqual({ headConfig: false, versionConfig: false, parents: false });
      // The same reads by a scoped-out member pass every seam: the counters see the loads.
      expect(await reads('OUT')).toEqual({ headConfig: true, versionConfig: true, parents: true });
    } finally {
      for (const seam of Object.values(seams)) seam.mockRestore();
    }
  });
});
