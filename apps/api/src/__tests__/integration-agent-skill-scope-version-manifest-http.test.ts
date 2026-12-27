/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): a read at a commit whose manifest cannot be read whole fails
 * closed, as the head config does. A member the scope applies to reads no
 * file there but the root manifest; the owner reads every file.
 *
 * The fixture (`helpers/agent-skill-scope-commits.ts`) declares the head
 * paths. Each commit holds the old layout (`prompts/writer.md`,
 * `lib/skills/notes/`):
 * - `lsTree`: the manifest names the old paths, and the git listing of the
 *   manifest files fails at that commit;
 * - `missing`: the manifest names the old paths and imports a file the
 *   commit does not hold;
 * - `notYaml`: the same, and the imported file is not YAML;
 * - `legacyBroken`: a `kortix.toml` that is not TOML;
 * - `legacyListing`: a `kortix.toml` whose conversion reads the commit's
 *   file listing, and that listing fails in git.
 * A legacy manifest that converts decides the scope by its conversion, as the
 * runtime reads it:
 * - `legacyImports`: a `kortix_version: 2` manifest that imports
 *   `shared/team.yaml`, which declares `writer` by its `file:` at the old path;
 * - `legacyFolder`: a `kortix.toml` that declares `editor` alone, and `writer`
 *   only in the OpenCode agents folder: the conversion names
 *   `agents/writer.md`, which the commit does not hold, and reads the folder
 *   file.
 * - `legacyV2FolderBroken`: a root that is not YAML, after `legacyV2Folder`, a
 *   `kortix_version: 2` root with the same folder agent: the commit reads as
 *   that conversion, and the folder file stays hidden.
 * - `legacyDeclared`: a `kortix_version: 2` root that declares `writer` at the
 *   old path, and a prompt file of `writer` in the OpenCode agents folder,
 *   which the conversion does not read: the folder file is hidden.
 * - `legacyDeclaredOwnDir`: the same in the OpenCode folder the root names
 *   (`custom/oc`), which the head does not name: the config at the commit
 *   hides the folder file. `legacyDeclaredOwnDirBroken`, a root that is not
 *   YAML after it, reads as that conversion: the folder file stays hidden.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { IMPORTS, NOT_YAML, OLD_FILES, OLD_ROOT, scopedCommits, type ScopedCommits } from './helpers/agent-skill-scope-commits';

const mirror = await import('../projects/git/mirror');

/** A legacy manifest: the conversion finds `writer`'s prompt file and the `notes` folder in the commit's listing. */
const LEGACY = 'kortix_version = 1\n\n[[agents]]\nname = "writer"\n\n[[agents]]\nname = "editor"\n';
/** A `kortix_version: 2` root that imports `shared/team.yaml`. */
const LEGACY_IMPORTING = 'kortix_version: 2\ndefault_agent: editor\nagents:\n  editor:\n    file: agents/editor.md\nimports:\n  - shared/team.yaml\n';
/** A `kortix.toml` that declares `editor` alone. */
const LEGACY_FOLDER = 'kortix_version = 1\n\n[[agents]]\nname = "editor"\n';
/** A `kortix_version: 2` root that declares `editor` alone. */
const LEGACY_V2_FOLDER = 'kortix_version: 2\ndefault_agent: editor\nagents:\n  editor:\n    file: agents/editor.md\n';
/** `writer`'s prompt in the OpenCode agents folder. */
const FOLDER_WRITER = '---\ndescription: Writes.\n---\nYou write. Old folder prompt.\n';
/** A `kortix_version: 2` root that declares `writer` at the old path, and `editor`. */
const LEGACY_V2_DECLARED = 'kortix_version: 2\ndefault_agent: editor\nagents:\n  writer:\n    file: prompts/writer.md\n  editor:\n    file: agents/editor.md\n';
/** The same, and the OpenCode folder it names: `custom/oc`. */
const LEGACY_V2_OWN_DIR = LEGACY_V2_DECLARED.replace('default_agent:', 'opencode:\n  config_dir: custom/oc\ndefault_agent:');
/** `writer`'s prompt in the OpenCode folder the root names, a file the conversion does not read. */
const OWN_DIR_WRITER = 'You write. Old prompt in its own folder.\n';

let w: ScopedCommits;
const restores: Array<() => void> = [];

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-version-manifest-http');
  w = await scopedCommits('agent-skill-scope-version-manifest', {
    lsTree: { files: { ...OLD_FILES, 'kortix.yaml': OLD_ROOT } },
    missing: { files: { ...OLD_FILES, 'kortix.yaml': OLD_ROOT + IMPORTS } },
    notYaml: { files: { ...OLD_FILES, 'kortix.yaml': OLD_ROOT + IMPORTS, 'shared/team.yaml': NOT_YAML } },
    legacyBroken: { files: { ...OLD_FILES, 'kortix.toml': 'kortix_version = 1\n[[agents]\nname = "writer"\n' } },
    legacyListing: { files: { ...OLD_FILES, 'kortix.toml': LEGACY } },
    legacyImports: { files: { ...OLD_FILES, 'kortix.yaml': LEGACY_IMPORTING, 'shared/team.yaml': 'agents:\n  writer:\n    file: prompts/writer.md\n' } },
    legacyFolder: { files: { ...OLD_FILES, 'kortix.toml': LEGACY_FOLDER, 'harnesses/opencode/agents/writer.md': FOLDER_WRITER } },
    legacyV2Folder: { files: { ...OLD_FILES, 'kortix.yaml': LEGACY_V2_FOLDER, 'harnesses/opencode/agents/writer.md': FOLDER_WRITER } },
    legacyV2FolderBroken: { parent: 'legacyV2Folder', files: { ...OLD_FILES, 'kortix.yaml': NOT_YAML, 'harnesses/opencode/agents/writer.md': FOLDER_WRITER } },
    legacyDeclared: { files: { ...OLD_FILES, 'kortix.yaml': LEGACY_V2_DECLARED, 'harnesses/opencode/agents/writer.md': FOLDER_WRITER } },
    legacyDeclaredOwnDir: { files: { ...OLD_FILES, 'kortix.yaml': LEGACY_V2_OWN_DIR, 'custom/oc/agents/writer.md': OWN_DIR_WRITER } },
    legacyDeclaredOwnDirBroken: { parent: 'legacyDeclaredOwnDir', files: { ...OLD_FILES, 'kortix.yaml': NOT_YAML, 'custom/oc/agents/writer.md': OWN_DIR_WRITER } },
  });
});

afterEach(() => {
  while (restores.length) restores.pop()!();
});

afterAll(async () => {
  await w?.remove();
});

/** Every git call that matches `fails` exits 128, as a tree the store cannot read. */
function gitFails(fails: (args: string[]) => boolean): () => number {
  const real = mirror.runGitCapture;
  let failed = 0;
  const spy = spyOn(mirror, 'runGitCapture').mockImplementation((async (args: string[], ...rest: unknown[]) => {
    if (!fails(args)) return (real as (...a: unknown[]) => unknown)(args, ...rest);
    failed += 1;
    return { exitCode: 128, stdout: '', stderr: 'fatal: synthetic tree read failure' };
  }) as typeof real);
  restores.push(() => spy.mockRestore());
  return () => failed;
}

describe('a commit whose manifest files cannot be listed', () => {
  test('the ls-tree of the manifest files fails: a member the scope applies to reads only the root manifest there, never "no manifest"', async () => {
    const sha = w.shas.lsTree!;
    const failed = gitFails((args) => args[1] === 'ls-tree' && args.includes('kortix.toml') && args.includes(sha));
    await w.expectNoFile('lsTree');
    expect(failed()).toBeGreaterThan(0);
  });
});

describe('a commit whose imports do not resolve', () => {
  test('an import the commit does not hold: a member the scope applies to reads only the root manifest there', async () => {
    await w.expectNoFile('missing');
  });

  test('an imported file that is not YAML: a member the scope applies to reads only the root manifest there', async () => {
    await w.expectNoFile('notYaml');
  });
});

describe('a commit whose legacy manifest does not convert', () => {
  test('a kortix.toml that is not TOML: a member the scope applies to reads only the root manifest there', async () => {
    await w.expectNoFile('legacyBroken');
  });

  test('the file listing the conversion reads fails: a member the scope applies to reads only the root manifest there', async () => {
    const failed = gitFails((args) => args[0] === 'ls-tree' && args[1] === '-r' && args[2] === '--name-only');
    await w.expectNoFile('legacyListing');
    expect(failed()).toBeGreaterThan(0);
  });
});

describe('a commit whose legacy manifest declares imports', () => {
  test("a kortix_version 2 manifest: the prompt file its imported file names by `file:` is hidden there", async () => {
    await w.expectHidden('legacyImports', 'prompts/writer.md');
  });
});

describe('a commit whose legacy manifest finds an agent only in the OpenCode folder', () => {
  test('the folder file the conversion read the prompt from is hidden there', async () => {
    await w.expectHidden('legacyFolder', 'harnesses/opencode/agents/writer.md');
  });

  test('a later root that is not YAML reads as that conversion: the folder file stays hidden there', async () => {
    await w.expectHidden('legacyV2FolderBroken', 'harnesses/opencode/agents/writer.md');
  });
});

describe('a commit whose legacy manifest declares an agent that has a prompt file in an OpenCode folder', () => {
  test('the folder file, which the conversion does not read, is hidden there', async () => {
    await w.expectHidden('legacyDeclared', 'harnesses/opencode/agents/writer.md');
    await w.expectHidden('legacyDeclared', 'prompts/writer.md');
  });

  test('in the OpenCode folder the root names: the config at the commit hides the folder file there', async () => {
    await w.expectHidden('legacyDeclaredOwnDir', 'custom/oc/agents/writer.md');
  });

  test('a later root that is not YAML reads as that conversion: the folder file stays hidden there', async () => {
    await w.expectHidden('legacyDeclaredOwnDirBroken', 'custom/oc/agents/writer.md');
  });
});
