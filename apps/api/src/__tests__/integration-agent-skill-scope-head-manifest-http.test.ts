/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): the agent and skill scope of the head config fails closed when
 * the head manifest cannot be read whole, and decides from every declaration
 * when it can. No saved config summary serves the head: each read is the live
 * read after a push. Each case moves the project's default branch to one
 * branch of the upstream.
 *
 * `main` declares the `writer` agent (`agents/writer.md`), the `editor` agent
 * and the `notes` skill (`skills/notes/`). IN is granted `writer` and `notes`;
 * OUT is scoped out of both. Both are project managers. IAM lets IN and the
 * owner use every agent and skill, so the scope does not apply to them.
 * - The head cannot decide the scope: the manifest `ls-tree` fails, its
 *   imports fail (a missing file, a file that is not YAML), a legacy file does
 *   not convert or its listing fails, `agents:` is not a map, or the default
 *   branch does not resolve when its manifest is read. OUT then gets no file
 *   but the root manifest: not listed, not read, not in `GET detail`. IN and
 *   the owner get every file.
 * - An agent the validator rejects still counts: its prompt file stays hidden.
 * - A legacy `kortix_version: 2` manifest with imports decides by its
 *   conversion, as the runtime reads it: `file:` is the prompt file, and a
 *   folder with a SKILL.md is a skill.
 * - An agent owns its prompt files in the legacy OpenCode folders (`agents/`
 *   and `agent/` in `harnesses/opencode`, `.kortix/opencode` and the folder
 *   the manifest names), whether the conversion reads the file or not: an
 *   agent found only in the OpenCode folder, an agent `agents:` declares, a
 *   later root that is not YAML that reads as that conversion, and a current
 *   manifest with a folder file `kortix validate --fix` left behind.
 * - An import listing that fails is not kept: the next read decides.
 * - A branch with no manifest keeps its answers: nothing is hidden, and no
 *   warn line is written.
 * - Repair mode: a scoped manager reads the root manifest and commits a fix
 *   to a branch, and writes no other file there.
 * - A write to a branch that does not exist answers `Branch not found`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { projects } from '@kortix/db';
import { db } from '../shared/db';
import { scopedProject, type ScopedProject, type Who } from './helpers/agent-skill-scope-workspace';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';

const configSummary = await import('../projects/config-summary/service');
const mirror = await import('../projects/git/mirror');
const { logger } = await import('../lib/logger');

const WRITER = 'You write. Private prompt.\n';
const MANIFEST = 'default_agent: editor\nagents:\n  writer:\n    prompt_file: agents/writer.md\n  editor:\n    prompt_file: agents/editor.md\nskills:\n  notes: skills/notes\n';
/** A root that declares `editor` and imports `shared/team.yaml`, where `writer` and `notes` would be declared. */
const IMPORTING = 'default_agent: editor\nagents:\n  editor:\n    prompt_file: agents/editor.md\nimports:\n  - shared/team.yaml\n';
const LEGACY = 'kortix_version = 1\n\n[[agents]]\nname = "writer"\n\n[[agents]]\nname = "editor"\n';
const NOT_YAML = 'agents: [unclosed\n';
/** A `kortix_version: 2` root that imports `shared/team.yaml`, where `writer` is declared by its `file:`; `notes` is found by its folder. */
const LEGACY_IMPORTING = 'kortix_version: 2\ndefault_agent: editor\nagents:\n  editor:\n    file: agents/editor.md\nimports:\n  - shared/team.yaml\n';
/** Every branch's files besides its manifest. */
const FILES: Record<string, string> = {
  'README.md': '# A synthetic workspace\n',
  'agents/writer.md': WRITER,
  'agents/editor.md': 'You edit.\n',
  'skills/notes/SKILL.md': '---\nname: notes\ndescription: Keep private notes.\n---\nBody.\n',
  'docs/guide.md': 'A guide.\n',
};
const PRIVATE = ['agents/writer.md', 'skills/notes/SKILL.md'];

/** A `kortix.toml` that declares `editor` alone: `writer` is found only in the OpenCode folder. */
const LEGACY_FOLDER = 'kortix_version = 1\n\n[[agents]]\nname = "editor"\n';
/** `writer`'s prompt in the OpenCode agents folder, with the frontmatter the conversion moves out. */
const FOLDER_WRITER = '---\ndescription: Writes.\n---\nYou write. Folder prompt.\n';
/** A `kortix_version: 2` root that declares `editor` alone: `writer` is found only in the OpenCode folder. */
const LEGACY_V2_FOLDER = 'kortix_version: 2\ndefault_agent: editor\nagents:\n  editor:\n    file: agents/editor.md\n';
/** A `kortix_version: 2` root that declares `writer` (`agents/writer.md`) and `editor`. */
const LEGACY_V2_DECLARED = 'kortix_version: 2\ndefault_agent: editor\nagents:\n  writer:\n    file: agents/writer.md\n  editor:\n    file: agents/editor.md\n';
/** The same, and the OpenCode folder it names: `custom/oc`. */
const LEGACY_V2_OWN_DIR = LEGACY_V2_DECLARED.replace('default_agent:', 'opencode:\n  config_dir: custom/oc\ndefault_agent:');
/** `writer`'s prompt in an OpenCode folder, a file the conversion of `LEGACY_V2_DECLARED` does not read. */
const LEFTOVER_WRITER = 'You write. Leftover folder prompt.\n';
/**
 * Branch name → its files besides `FILES`, less `without`. `base`: the branch
 * it is cut from (`main` when absent), listed before it. `orphan`: a history
 * of its own, with no earlier manifest.
 */
const BRANCHES: Record<string, { files: Record<string, string>; without?: string[]; base?: string; orphan?: boolean }> = {
  // `main`'s files in a commit no other test reads: the git read cache holds nothing of it.
  lsTree: { files: { 'kortix.yaml': MANIFEST } },
  importMissing: { files: { 'kortix.yaml': IMPORTING } },
  importNotYaml: { files: { 'kortix.yaml': IMPORTING, 'shared/team.yaml': NOT_YAML } },
  agentsList: { files: { 'kortix.yaml': 'default_agent: editor\nagents:\n  - writer\n  - editor\nskills:\n  notes: skills/notes\n' } },
  rejected: { files: { 'kortix.yaml': MANIFEST.replace('prompt_file: agents/writer.md\n', 'prompt_file: agents/writer.md\n    connectors_required:\n      - github\n') } },
  legacy: { files: { 'kortix.toml': LEGACY } },
  legacyImports: { files: { 'kortix.yaml': LEGACY_IMPORTING, 'shared/team.yaml': 'agents:\n  writer:\n    file: agents/writer.md\n' } },
  legacyListing: { files: { 'kortix.toml': LEGACY } },
  legacyBroken: { files: { 'kortix.toml': 'kortix_version = 1\n[[agents]\nname = "writer"\n' } },
  // No `agents/writer.md`: the conversion names it as `writer`'s prompt, and reads the folder file.
  legacyFolder: { files: { 'kortix.toml': LEGACY_FOLDER, 'harnesses/opencode/agents/writer.md': FOLDER_WRITER }, without: ['agents/writer.md'] },
  // The same with a `kortix_version: 2` root; then a root that is not YAML on top: it reads as that conversion.
  legacyV2Folder: { files: { 'kortix.yaml': LEGACY_V2_FOLDER, 'harnesses/opencode/agents/writer.md': FOLDER_WRITER }, without: ['agents/writer.md'] },
  legacyV2FolderBroken: { files: { 'kortix.yaml': NOT_YAML, 'harnesses/opencode/agents/writer.md': FOLDER_WRITER }, without: ['agents/writer.md'], base: 'legacyV2Folder' },
  // `agents:` declares `writer` at `agents/writer.md`: the conversion does not read the folder files.
  legacyDeclared: { files: { 'kortix.yaml': LEGACY_V2_DECLARED, 'harnesses/opencode/agents/writer.md': LEFTOVER_WRITER, '.kortix/opencode/agent/writer.md': LEFTOVER_WRITER } },
  // The same in the OpenCode folder the manifest names; then a root that is not YAML on top: it reads as that conversion.
  legacyDeclaredOwnDir: { files: { 'kortix.yaml': LEGACY_V2_OWN_DIR, 'custom/oc/agents/writer.md': LEFTOVER_WRITER } },
  legacyDeclaredOwnDirBroken: { files: { 'kortix.yaml': NOT_YAML, 'custom/oc/agents/writer.md': LEFTOVER_WRITER }, base: 'legacyDeclaredOwnDir' },
  // A current manifest, and a legacy folder file `kortix validate --fix` left behind.
  leftoverFolder: { files: { 'kortix.yaml': MANIFEST, 'harnesses/opencode/agents/writer.md': LEFTOVER_WRITER } },
  // `shared/team.yaml` declares `writer` and `notes`; its listing fails on the first read only.
  importOnce: { files: { 'kortix.yaml': IMPORTING, 'shared/team.yaml': 'agents:\n  writer:\n    prompt_file: agents/writer.md\nskills:\n  notes: skills/notes\n' } },
  // `main`'s files in a commit no other test reads: the branch stops resolving when the manifest is read.
  refGone: { files: { 'kortix.yaml': MANIFEST } },
  noManifest: { files: {} },
  repair: { files: { 'kortix.yaml': NOT_YAML }, orphan: true },
  repairFix: { files: { 'kortix.yaml': NOT_YAML }, orphan: true },
};

let upstream: LocalGitUpstream;
let p: ScopedProject;
const restores: Array<() => void> = [];

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-head-manifest-http');
  upstream = createLocalGitUpstream('agent-skill-scope-head-manifest', { ...FILES, 'kortix.yaml': MANIFEST });
  const work = join(dirname(upstream.repoUrl), 'work-2');
  execFileSync('git', ['clone', '-q', upstream.repoUrl, work], { stdio: 'pipe' });
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], { cwd: work, stdio: 'pipe' }).toString().trim();
  for (const [name, { files, without = [], base = 'main', orphan }] of Object.entries(BRANCHES)) {
    git('checkout', '-q', ...(orphan ? ['--orphan', name] : ['-B', name, base]));
    git('rm', '-rqf', '--ignore-unmatch', '.');
    for (const [path, content] of Object.entries({ ...FILES, ...files }).filter(([path]) => !without.includes(path))) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), content);
    }
    git('add', '-A');
    // `--allow-empty`: `lsTree` holds `main`'s tree.
    git('commit', '-q', '--allow-empty', '-m', name);
  }
  git('push', '-q', 'origin', ...Object.keys(BRANCHES));
  p = await scopedProject('agent-skill-scope-head-manifest', upstream.repoUrl, [['agent', 'writer'], ['skill', 'notes']]);
});

afterEach(() => {
  while (restores.length) restores.pop()!();
});

afterAll(async () => {
  await p?.remove();
  upstream?.remove();
});

/** The project's default branch is `branch`, and no saved config summary serves it. */
async function headAt(branch: string): Promise<void> {
  await db.update(projects).set({ defaultBranch: branch }).where(eq(projects.projectId, p.projectId));
  const spy = spyOn(configSummary, 'savedProjectConfig').mockResolvedValue(null);
  restores.push(() => spy.mockRestore());
}

/** The warn lines the scope writes, counted from here. */
function scopeWarnings(): () => number {
  const spy = spyOn(logger, 'warn');
  restores.push(() => spy.mockRestore());
  return () => spy.mock.calls.filter((call) => String(call[0]).startsWith('[resource-denier]')).length;
}

/** Every git call that matches `fails` exits 128 with `stderr`: by default, a tree the store cannot read. */
function gitFails(fails: (args: string[]) => boolean, stderr = 'fatal: synthetic tree read failure'): () => number {
  const real = mirror.runGitCapture;
  let failed = 0;
  const spy = spyOn(mirror, 'runGitCapture').mockImplementation((async (args: string[], ...rest: unknown[]) => {
    if (!fails(args)) return (real as (...a: unknown[]) => unknown)(args, ...rest);
    failed += 1;
    return { exitCode: 128, stdout: '', stderr };
  }) as typeof real);
  restores.push(() => spy.mockRestore());
  return () => failed;
}

const listed = async (who: Who) => {
  const res = await p.jsonAs(who, '/files');
  expect(res.status).toBe(200);
  return (res.body as Array<{ path: string }>).map((f) => f.path).sort();
};

/**
 * The head cannot decide the scope: OUT gets no file but the root manifest
 * (`manifest`), with one warn line per request. The scope does not apply to
 * IN: IN reads every file, and writes no warn line. The owner gets every file.
 */
async function expectNoFile(manifest: string): Promise<void> {
  const warnings = scopeWarnings();
  expect(await listed('OUT')).toEqual([manifest]);
  for (const path of [...PRIVATE, 'docs/guide.md', 'README.md']) {
    const res = await p.jsonAs('OUT', `/files/content?path=${path}`);
    expect([path, res.status, res.body]).toEqual([path, 404, { error: 'File not found' }]);
    expect([path, (await p.jsonAs('IN', `/files/content?path=${path}`)).status]).toEqual([path, 200]);
  }
  expect((await p.jsonAs('OUT', `/files/content?path=${manifest}`)).status).toBe(200);
  const detail = await p.jsonAs('OUT', '/detail');
  expect([detail.status, (detail.body.files as Array<{ path: string }>).map((f) => f.path)]).toEqual([200, [manifest]]);
  // One warn line per OUT request: the listing, four reads, the manifest read, the detail.
  expect(warnings()).toBe(7);
  const owner = await listed('OWNER');
  expect(owner).toEqual(expect.arrayContaining([...PRIVATE, 'docs/guide.md', 'README.md', manifest]));
  expect((await p.jsonAs('OWNER', '/files/content?path=agents/writer.md')).body.content).toBe(WRITER);
}

/** The head decides the scope: OUT gets 404 on `hidden` and reads `docs/guide.md`; IN reads `hidden`; no warn line. */
async function expectScoped(hidden: string[]): Promise<void> {
  const warnings = scopeWarnings();
  for (const path of hidden) {
    expect([path, await p.jsonAs('OUT', `/files/content?path=${path}`)]).toEqual([path, { status: 404, body: { error: 'File not found' } }]);
    expect([path, (await p.jsonAs('IN', `/files/content?path=${path}`)).status]).toEqual([path, 200]);
  }
  expect((await p.jsonAs('OUT', '/files/content?path=docs/guide.md')).status).toBe(200);
  expect(warnings()).toBe(0);
}

describe('a head manifest that is read whole decides the scope', () => {
  test('main: OUT gets 404 on the prompt file and the skill folder it is scoped out of, and reads the rest', async () => {
    await headAt('main');
    await expectScoped(PRIVATE);
  });

  test('a legacy kortix.toml: the converted manifest decides it', async () => {
    await headAt('legacy');
    await expectScoped(PRIVATE);
  });

  test('a legacy kortix_version 2 manifest with imports: its conversion decides it', async () => {
    await headAt('legacyImports');
    await expectScoped(PRIVATE);
  });

  test("an agent the validator rejects still counts: its prompt file stays hidden from OUT", async () => {
    await headAt('rejected');
    await expectScoped(PRIVATE);
  });

  test('a legacy kortix.toml whose agent is found only in the OpenCode folder: the folder file the conversion read stays hidden from OUT', async () => {
    await headAt('legacyFolder');
    await expectScoped(['harnesses/opencode/agents/writer.md', 'skills/notes/SKILL.md']);
    // GET detail: OUT's file list leaves the folder file out.
    for (const who of ['OUT', 'OWNER'] as const) {
      const detail = await p.jsonAs(who, '/detail');
      const files = (detail.body.files as Array<{ path: string }>).map((f) => f.path);
      expect([who, detail.status, files.includes('harnesses/opencode/agents/writer.md')]).toEqual([who, 200, who === 'OWNER']);
    }
  });

  test('a root that is not YAML reads as the last legacy conversion: the folder file that conversion read the prompt from stays hidden from OUT', async () => {
    await headAt('legacyV2FolderBroken');
    await expectScoped(['harnesses/opencode/agents/writer.md', 'skills/notes/SKILL.md']);
  });

  test('a legacy manifest that declares `writer`: its prompt files in the OpenCode folders, which the conversion does not read, stay hidden from OUT', async () => {
    await headAt('legacyDeclared');
    await expectScoped([...PRIVATE, 'harnesses/opencode/agents/writer.md', '.kortix/opencode/agent/writer.md']);
  });

  test('the OpenCode folder a legacy manifest names: the prompt file of `writer` there stays hidden from OUT, and GET detail keeps the folder name server-side', async () => {
    await headAt('legacyDeclaredOwnDir');
    await expectScoped([...PRIVATE, 'custom/oc/agents/writer.md']);
    for (const who of ['OUT', 'OWNER'] as const) {
      const detail = await p.jsonAs(who, '/detail');
      const files = (detail.body.files as Array<{ path: string }>).map((f) => f.path);
      expect([who, detail.status, 'legacy_opencode_dir' in detail.body.config, files.includes('custom/oc/agents/writer.md')]).toEqual([who, 200, false, who === 'OWNER']);
    }
  });

  test('a root that is not YAML reads as the last legacy conversion: the prompt file in the OpenCode folder that conversion names stays hidden from OUT', async () => {
    await headAt('legacyDeclaredOwnDirBroken');
    await expectScoped([...PRIVATE, 'custom/oc/agents/writer.md']);
  });

  test('a current manifest: a legacy OpenCode-folder prompt file of `writer` left in the repository stays hidden from OUT', async () => {
    await headAt('leftoverFolder');
    await expectScoped([...PRIVATE, 'harnesses/opencode/agents/writer.md']);
  });

  test('an import listing that fails once is not kept: the next read lists it again and decides the scope', async () => {
    await headAt('importOnce');
    const failed = gitFails((args) => args[1] === 'ls-tree' && args[2] === '-r' && args.includes('shared/team.yaml'));
    expect((await p.jsonAs('OUT', '/files/content?path=docs/guide.md')).status).toBe(404);
    expect(failed()).toBeGreaterThan(0);
    restores.splice(0).reverse().forEach((restore) => restore());
    await headAt('importOnce');
    await expectScoped(PRIVATE);
  });
});

describe('a head manifest that cannot be read whole hides every file but the root manifest', () => {
  test('the ls-tree of the manifest fails: the read is unreadable, never "no manifest"', async () => {
    await headAt('lsTree');
    const failed = gitFails((args) => args[1] === 'ls-tree' && args.includes('kortix.yml') && args.includes('kortix.toml'));
    await expectNoFile('kortix.yaml');
    expect(failed()).toBeGreaterThan(0);
  });

  test('its imports fail: an imported file that is missing, or not YAML', async () => {
    for (const branch of ['importMissing', 'importNotYaml']) {
      await headAt(branch);
      await expectNoFile('kortix.yaml');
      restores.splice(0).reverse().forEach((restore) => restore());
    }
  });

  test('a legacy kortix.toml that does not parse', async () => {
    await headAt('legacyBroken');
    await expectNoFile('kortix.toml');
  });

  test('the listing a legacy kortix.toml converts from fails', async () => {
    await headAt('legacyListing');
    const failed = gitFails((args) => args[0] === 'ls-tree' && args[1] === '-r' && args[2] === '--name-only');
    await expectNoFile('kortix.toml');
    expect(failed()).toBeGreaterThan(0);
  });

  test('`agents:` is not a map', async () => {
    await headAt('agentsList');
    await expectNoFile('kortix.yaml');
  });
});

describe('a default branch that does not resolve when its manifest is read cannot decide the scope', () => {
  test('the manifest ls-tree answers "not a valid object name": OUT reads only the root manifest, never as for "no manifest"', async () => {
    await headAt('refGone');
    const failed = gitFails((args) => args[1] === 'ls-tree' && args.includes('kortix.yml') && args.includes('kortix.toml'), 'fatal: Not a valid object name refGone');
    const warnings = scopeWarnings();
    for (const path of [...PRIVATE, 'docs/guide.md']) {
      expect([path, await p.jsonAs('OUT', `/files/content?path=${path}`)]).toEqual([path, { status: 404, body: { error: 'File not found' } }]);
    }
    expect((await p.jsonAs('OUT', '/files/content?path=kortix.yaml')).status).toBe(200);
    expect(warnings()).toBe(4);
    expect(failed()).toBeGreaterThan(0);
    expect((await p.jsonAs('OWNER', '/files/content?path=agents/writer.md')).body.content).toBe(WRITER);
  });

  test('a default branch nobody pushed: the owner reads "no manifest"; for OUT the scope fails closed, with one warn line', async () => {
    await headAt('never-pushed');
    const warnings = scopeWarnings();
    const owner = await p.jsonAs('OWNER', '/detail');
    expect([owner.status, owner.body.config.manifest_health.state, warnings()]).toEqual([200, 'missing', 0]);
    const out = await p.jsonAs('OUT', '/detail');
    expect([out.status, out.body.files, warnings()]).toEqual([200, [], 1]);
  });
});

describe('a head with no manifest keeps its answers', () => {
  test('a branch with no manifest: nothing is hidden, and no warn line is written', async () => {
    await headAt('noManifest');
    const warnings = scopeWarnings();
    for (const path of [...PRIVATE, 'docs/guide.md']) expect([path, (await p.jsonAs('OUT', `/files/content?path=${path}`)).status]).toEqual([path, 200]);
    expect(warnings()).toBe(0);
  });

});

describe('writes while the scope fails closed', () => {
  test('a write to a branch that does not exist answers Branch not found, with no warn line', async () => {
    await headAt('main');
    const warnings = scopeWarnings();
    const res = await p.send('OUT', 'PUT', '/files/content', { path: 'docs/guide.md', ref: 'no-such-branch', content: 'Edited.\n', expected_revision: '0'.repeat(40) });
    expect([res.status, res.body]).toEqual([404, { error: 'Branch not found' }]);
    expect(warnings()).toBe(0);
  });

  // Last: it commits to `repairFix`.
  test('repair mode: a scoped manager reads the manifest that does not parse and commits a fix to a branch', async () => {
    await headAt('repair');
    const read = await p.jsonAs('OUT', '/files/content?path=kortix.yaml');
    expect([read.status, read.body.content]).toEqual([200, NOT_YAML]);
    expect((await p.jsonAs('OUT', '/files/content?path=agents/writer.md')).status).toBe(404);
    // `repairFix` holds the same manifest that does not parse.
    const revision = createHash('sha1').update(`blob ${Buffer.byteLength(NOT_YAML)}\0`).update(NOT_YAML).digest('hex');
    const other = await p.send('OUT', 'PUT', '/files/content', { path: 'agents/writer.md', ref: 'repairFix', content: 'Edited.\n', expected_revision: '0'.repeat(40) });
    expect([other.status, other.body]).toEqual([404, { error: 'File not found' }]);
    const res = await p.send('OUT', 'PUT', '/files/content', { path: 'kortix.yaml', ref: 'repairFix', content: MANIFEST, expected_revision: revision });
    expect(res.status).toBe(200);
    expect(execFileSync('git', ['--git-dir', upstream.repoUrl, 'show', 'repairFix:kortix.yaml']).toString()).toBe(MANIFEST);
  });
});
