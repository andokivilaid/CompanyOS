/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * the AD49 walk sees a path the way the readers open it, and with
 * `path_access` on a change may not write a repository path in a spelling a
 * reader opens otherwise (Strix review 4 of PR #14423).
 *
 * Both config stores drop empty and `.` segments (`canonicalTreePath`: the
 * git store's `normalizeTreePath`, the volume's `volumeReadPath`), so
 * `memory//job.yaml` opens `memory/job.yaml`. pi and the release builder
 * resolve a leading `/` and `..` (`./` + the value, `posix.normalize`), and
 * a URL decoder, a `\` separator or a `?` / `#` suffix can name another
 * file. With the flag on, a key that newly holds such a spelling is refused
 * (400 `config_path_invalid`, the value as written in `paths`), beside the
 * content rule (the content path it opens in `paths`). A spelling the head
 * already holds saves its other changes. Flag off answers as before. Every
 * fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { CONFIG, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { eq } = await import('drizzle-orm');
const { configVolumes, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { normalizeTreePath } = await import('../projects/git/mirror');
const { volumeConfigReader } = await import('../projects/config-source/volume');

const world = pathAccessSeedWorld('kortix-content-spelling-');
const { fx, workspaceAt } = world;

beforeAll(() => world.setup('integration-path-access-content-spelling'));
afterAll(() => world.teardown());

/** A YAML single-quoted scalar: every character as written, a backslash and a `#` too. */
const yq = (v: string) => `'${v.replace(/'/g, "''")}'`;

/** Workspace content the keys below name, beside CONFIG. */
const CONTENT: Record<string, string> = {
  'memory/notes.md': 'Synthetic notes.\n',
  'memory/second.md': 'You are second. A synthetic prompt.\n',
  'memory/extra.yaml': 'agents:\n  extra:\n    description: Synthetic.\n    prompt: You are extra.\n    tools: "*"\n    kortix_permissions: [project.read]\n    connectors: []\n    secrets: []\n',
  'memory/base.containerfile': 'FROM ubuntu:24.04\n',
  'memory/crm.json': '{"openapi":"3.0.0","info":{"title":"synthetic","version":"1"},"paths":{}}\n',
  'memory/job.yaml': 'tasks:\n  - path: memory/tasks\n',
  'memory/tasks/one/task.toml': 'version = "1.0"\n',
};

/** Every key the walk reads but `imports`, each with the content path it names. */
const KEYS = {
  agent: 'memory/second.md',
  command: 'memory/notes.md',
  skill: 'memory/skills/vault',
  tool: 'apps/site/x.ts',
  environment: 'memory/base.containerfile',
  spec: 'memory/crm.json',
  pi: 'memory/ext.ts',
  piSource: 'apps/site/ext',
  evalConfig: 'memory/job.yaml',
  evalTasks: 'memory/tasks',
  evalDatasets: 'memory/datasets',
  sandbox: 'memory/old.containerfile',
  template: 'apps/site/older.containerfile',
} as const;
type Key = keyof typeof KEYS;
const IMPORT = 'memory/extra.yaml';

/**
 * The change that writes `spell(path)` at every key of `keys`: agent
 * `second` in its own file, the rest in the root (`root`, the head's).
 */
function keysChange(root: string, spell: (path: string) => string, keys: readonly Key[] = Object.keys(KEYS) as Key[]) {
  const at = (key: Key) => yq(spell(KEYS[key]));
  const has = new Set(keys);
  let text = root;
  if (has.has('skill')) text = text.replace('  triage: skills/triage\n', `  triage: skills/triage\n  vault: ${at('skill')}\n`);
  const lines: string[] = [];
  const crm = `  - slug: synthetic-crm\n    provider: openapi\n    spec: ${at('spec')}\n`;
  // After the switch the root declares no connector (AD91): the path check answers before the file check.
  if (has.has('spec')) {
    if (text.includes('\nconnectors:\n')) text = text.replace('\nconnectors:\n', `\nconnectors:\n${crm}`);
    else lines.push('connectors:', crm.trimEnd());
  }
  if (has.has('command')) lines.push('commands:', '  ship:', '    description: Synthetic.', `    prompt_file: ${at('command')}`);
  if (has.has('tool')) lines.push('tools:', `  lookup: ${at('tool')}`);
  if (has.has('environment')) lines.push('environments:', '  base:', `    dockerfile: ${at('environment')}`);
  if (has.has('pi') || has.has('piSource')) lines.push('extensions:');
  if (has.has('pi')) lines.push('  audit:', `    pi: ${at('pi')}`);
  if (has.has('piSource')) lines.push('  bundle:', '    pi:', `      source: ${at('piSource')}`);
  if (has.has('evalConfig') || has.has('evalTasks') || has.has('evalDatasets')) lines.push('evals:');
  if (has.has('evalConfig')) lines.push('  nightly:', `    config: ${at('evalConfig')}`);
  if (has.has('evalTasks') || has.has('evalDatasets')) lines.push('  inline:');
  if (has.has('evalTasks')) lines.push(`    tasks: ${at('evalTasks')}`);
  if (has.has('evalDatasets')) lines.push('    datasets:', `      - path: ${at('evalDatasets')}`);
  if (has.has('sandbox')) lines.push('sandboxes:', '  - slug: old', `    dockerfile: ${at('sandbox')}`);
  if (has.has('template')) lines.push('sandbox:', '  templates:', '    - slug: older', `      dockerfile: ${at('template')}`);
  const files = [{ path: 'kortix.yaml', content: `${text}${lines.length ? `${lines.join('\n')}\n` : ''}` }];
  if (has.has('agent')) {
    files.push({
      path: 'agents/second.yaml',
      content: `agents:\n  second:\n    description: Synthetic.\n    prompt_file: ${at('agent')}\n    tools: "*"\n    kortix_permissions: [project.read]\n    connectors: []\n    secrets: []\n`,
    });
  }
  return files;
}

/** The root with `spell(IMPORT)` imported after `agents/`. */
const importChange = (root: string, spell: (path: string) => string) => [{ path: 'kortix.yaml', content: root.replace('  - agents/\n', `  - agents/\n  - ${yq(spell(IMPORT))}\n`) }];

const change = (w: Workspace, files: Array<{ path: string; content: string }>, message = 'synthetic: spelled paths') =>
  call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: fx.headOf(w), message, files, removes: [] });

/**
 * The spellings, each with whether the stores open the content path it
 * spells (`opens`: empty and `.` segments dropped; a space trimmed, as
 * `safeRepoPath` and the Dockerfile reader trim it). The others name no
 * content as the stores open them (a leading `/` and `..` they refuse; `\`
 * and `%2F` they open as written) or name it as written (`?`, `#`).
 */
const SPELLINGS: Array<[name: string, spell: (path: string) => string, opens: boolean]> = [
  ['an empty segment (memory//x)', (p) => p.replace('/', '//'), true],
  ['a leading ./ (./memory/x)', (p) => `./${p}`, true],
  ['a . segment (memory/./x)', (p) => p.replace('/', '/./'), true],
  ['a trailing / (memory/x/)', (p) => `${p}/`, true],
  ['a leading space ( memory/x)', (p) => ` ${p}`, true],
  ['a leading / (/memory/x)', (p) => `/${p}`, false],
  ['a .. segment (docs/../memory/x)', (p) => `docs/../${p}`, false],
  ['a backslash (memory\\x)', (p) => p.replace('/', '\\'), false],
  ['a percent-encoded / (memory%2Fx)', (p) => p.replace('/', '%2F'), false],
  ['a ? suffix (memory/x?raw=1)', (p) => `${p}?raw=1`, false],
  ['a # suffix (memory/x#top)', (p) => `${p}#top`, false],
];
const sorted = (paths: Iterable<string>) => [...new Set(paths)].sort();

describe('flag on: a walked key newly written in a spelling a reader opens otherwise is refused', () => {
  let w: Workspace;
  beforeAll(async () => {
    w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT });
  });

  test.each(SPELLINGS)('every key but imports, written with %s: 400 config_path_invalid naming each value as written (and the content path the stores open), nothing saved', async (_name, spell, opens) => {
    const head = fx.headOf(w);
    const root = fx.fileAtHead(w, 'kortix.yaml')!;
    const r = await change(w, keysChange(root, spell));
    const paths = Object.values(KEYS);
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_invalid', sorted([...paths.map(spell), ...(opens ? paths : [])])]);
    expect([fx.headOf(w), fx.fileAtHead(w, 'kortix.yaml'), fx.fileAtHead(w, 'agents/second.yaml')]).toEqual([head, root, null]);
  });

  test.each(SPELLINGS)('an import written with %s: 400 config_path_invalid naming it (a folder import may end in one /, and then names content)', async (name, spell) => {
    const head = fx.headOf(w);
    const r = await change(w, importChange(fx.fileAtHead(w, 'kortix.yaml')!, spell));
    // `memory/extra.yaml/` is an import's own spelling of a folder (manifest-schema IMPORT_PATH_PATTERN): the resolver reads the file, which is content.
    const expected = name.startsWith('a trailing /') ? [IMPORT] : [spell(IMPORT)];
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_invalid', expected]);
    expect(fx.headOf(w)).toBe(head);
  });

  test('the keys the manifest validator accepts as memory//x (Strix: such a change saved, and content became config): 400 config_path_invalid, nothing saved', async () => {
    const head = fx.headOf(w);
    const keys: Key[] = ['environment', 'spec', 'evalConfig', 'evalTasks', 'evalDatasets', 'sandbox', 'template'];
    const spell = (p: string) => p.replace('/', '//');
    const r = await change(w, keysChange(fx.fileAtHead(w, 'kortix.yaml')!, spell, keys));
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_invalid', sorted(keys.flatMap((k) => [KEYS[k], spell(KEYS[k])]))]);
    expect(fx.headOf(w)).toBe(head);
  });

  test('the answer names both rules: the spelling, and workspace content', async () => {
    const r = await change(w, keysChange(fx.fileAtHead(w, 'kortix.yaml')!, (p) => p.replace('/', '//'), ['environment']));
    expect([r.status, r.body.paths]).toEqual([400, ['memory//base.containerfile', 'memory/base.containerfile']]);
    expect(String(r.body.error)).toContain('workspace content');
    expect(String(r.body.error)).toContain('as every reader opens it');
  });

  test('a spelling that names no content is refused too (agents//x.md)', async () => {
    const root = fx.fileAtHead(w, 'kortix.yaml')!;
    const r = await change(w, [{ path: 'kortix.yaml', content: `${root}environments:\n  base:\n    dockerfile: 'docker//base.containerfile'\n` }]);
    expect([r.status, r.body.code, r.body.paths]).toEqual([400, 'config_path_invalid', ['docker//base.containerfile']]);
  });
});

/**
 * Spellings the manifest validator accepts at each key (check 6 refuses the
 * rest whatever the head holds): what a head written before this rule can
 * hold and still save.
 */
const HEAD_SPELLINGS: Partial<Record<Key, (path: string) => string>> = {
  command: (p) => `${p}/`,
  tool: (p) => ` ${p}`,
  environment: (p) => p.replace('/', '//'),
  spec: (p) => p.replace('/', '/./'),
  evalConfig: (p) => `./${p}`,
  evalTasks: (p) => p.replace('/', '%2F'),
  evalDatasets: (p) => p.replace('/', '\\'),
  sandbox: (p) => `${p}#top`,
  template: (p) => `${p}?raw=1`,
};
const headKeys = Object.keys(HEAD_SPELLINGS) as Key[];
const headSpell = (path: string) => {
  const key = (Object.keys(KEYS) as Key[]).find((k) => KEYS[k] === path)!;
  return HEAD_SPELLINGS[key]!(path);
};

/** A seeded workspace whose head another writer (a sandbox, the import) landed with HEAD_SPELLINGS. */
async function spelledHead() {
  const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT });
  const files = Object.fromEntries(keysChange(fx.fileAtHead(w, 'kortix.yaml')!, headSpell, headKeys).map((f) => [f.path, f.content]));
  const id = world.fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, files);
  await db.update(configVolumes).set({ headVersionId: id }).where(eq(configVolumes.projectId, w.projectId));
  return w;
}

describe('flag on: a spelling the head already holds', () => {
  test('an edit of another file saves (200)', async () => {
    const w = await spelledHead();
    const r = await change(w, [{ path: 'skills/triage/SKILL.md', content: '---\nname: triage\ndescription: synthetic\n---\n\n# triage\n\nEdited.\n' }], 'synthetic: edit the skill');
    expect([r.status, r.body.status, r.body.code ?? null]).toEqual([200, 'applied', null]);
  });

  test('rewritten as the readers open it, a content declaration is a new declaration: 400 naming the content path; removing the key saves (200)', async () => {
    const w = await spelledHead();
    const root = fx.fileAtHead(w, 'kortix.yaml')!;
    const respelled = await change(w, [{ path: 'kortix.yaml', content: root.replace("dockerfile: 'memory//base.containerfile'", "dockerfile: 'memory/base.containerfile'") }]);
    expect([respelled.status, respelled.body.code, respelled.body.paths]).toEqual([400, 'config_path_invalid', ['memory/base.containerfile']]);
    const removed = await change(w, [{ path: 'kortix.yaml', content: root.replace("environments:\n  base:\n    dockerfile: 'memory//base.containerfile'\n", '') }]);
    expect([removed.status, removed.body.status, removed.body.code ?? null]).toEqual([200, 'applied', null]);
  });
});

describe('flag off: the answers do not change', () => {
  async function offWorkspace() {
    const files = { ...CONFIG, ...CONTENT };
    const w = await fx.workspace('on', { main: files, volume: files });
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, change_request_automerge: true } } }).where(eq(projects.projectId, w.projectId));
    return w;
  }

  test('every key the validator accepts, written with an empty segment: applied (200), and the head keeps the text', async () => {
    const w = await offWorkspace();
    const files = keysChange(fx.fileAtHead(w, 'kortix.yaml')!, (p) => p.replace('/', '//'), ['environment', 'spec', 'evalConfig', 'evalTasks', 'evalDatasets', 'sandbox', 'template']);
    const r = await change(w, files);
    expect([r.status, r.body.status ?? null, r.body.code ?? null]).toEqual([200, 'applied', null]);
    expect(fx.fileAtHead(w, 'kortix.yaml')).toBe(files[0]!.content);
  });

  test('a prompt_file written with an empty segment: 422 MANIFEST_INVALID, as the validator answers it', async () => {
    const w = await offWorkspace();
    const r = await change(w, keysChange(fx.fileAtHead(w, 'kortix.yaml')!, (p) => p.replace('/', '//'), ['command']));
    expect([r.status, r.body.code]).toEqual([422, 'MANIFEST_INVALID']);
  });
});

describe('the readers open a spelled path where the walk records it', () => {
  test('both stores drop empty and `.` segments (memory//x, ./memory/x, memory/./x, memory/x/) and refuse a leading / and ..; the walk records the same path', async () => {
    const { openedPath } = await import('../projects/config-source/config-paths');
    const w = await workspaceAt('seeded', { ...CONFIG, ...CONTENT });
    const volume = volumeConfigReader({ projectId: w.projectId, manifestPath: null });
    for (const spelled of ['memory//notes.md', './memory/notes.md', 'memory/./notes.md', 'memory/notes.md/', './/memory///./notes.md']) {
      expect([spelled, await volume.readFile(spelled), normalizeTreePath(spelled), openedPath(spelled)]).toEqual([spelled, CONTENT['memory/notes.md'], 'memory/notes.md', 'memory/notes.md']);
    }
    for (const spelled of ['/memory/notes.md', 'docs/../memory/notes.md']) {
      const volumeRead = await volume.readFile(spelled).then(() => 'read', (err: Error) => err.name);
      const gitRead = (() => {
        try {
          return normalizeTreePath(spelled);
        } catch (err) {
          return (err as Error).message;
        }
      })();
      expect([spelled, volumeRead, gitRead, openedPath(spelled)]).toEqual([spelled, 'ConfigPathInvalidError', 'Invalid path', null]);
    }
  });
});
