/**
 * What a config path is (Config Volume Plan P3.2): the files that move to the
 * config volume, each with the class that says why. Everything else is
 * workspace content (plan task P6.1).
 */
import { describe, expect, test } from 'bun:test';
import { CONFIG_PATH_CONTROL_CHARACTER } from '@kortix/api-contract';
import { KORTIX_JSON_SCHEMA, readEvalSuites, resolveManifestImports, validateManifest, walkRepositoryPaths } from '@kortix/manifest-schema';
import { canonicalTreePath } from '../../shared/config-folders';
import { BOX_COMMAND_KEYS, boxCommandKeys, configPathClass, configPathsByName, configReferences, contentDeclarations, isCanonicalPath, isConfigPath, isContentPath, levelOpensPath, manifestReferences, misspelledReferences, namesContent, openedPath, type ConfigPathRules } from './config-paths';

const classes = (paths: string[], rules?: ConfigPathRules) => Object.fromEntries(paths.map((p) => [p, configPathClass(p, rules)]));
const notConfig = (paths: string[], rules?: ConfigPathRules) => paths.filter((p) => isConfigPath(p, rules));

describe('configPathClass', () => {
  test('the manifest names, the root files and the fixed folders have their class', () => {
    expect(
      classes([
        'kortix.yaml',
        'kortix.yml',
        'kortix.toml',
        'AGENTS.md',
        'CLAUDE.md',
        'agents/team/lead.md',
        'skills/notes/assets/logo.png',
        'workflows/nightly.yaml',
        'tools/search.ts',
        'evals/smoke/task.toml',
        'prompts/review.md',
        'commands/ship.md',
        'connectors/crm.yaml',
        'triggers/team/weekly.yaml',
        'harnesses/opencode/opencode.json',
        '.kortix/opencode/agents/old.md',
      ]),
    ).toEqual({
      'kortix.yaml': 'manifest',
      'kortix.yml': 'manifest',
      'kortix.toml': 'manifest',
      'AGENTS.md': 'convention',
      'CLAUDE.md': 'convention',
      'agents/team/lead.md': 'convention',
      'skills/notes/assets/logo.png': 'convention',
      'workflows/nightly.yaml': 'convention',
      'tools/search.ts': 'convention',
      'evals/smoke/task.toml': 'convention',
      'prompts/review.md': 'convention',
      'commands/ship.md': 'convention',
      'connectors/crm.yaml': 'convention',
      'triggers/team/weekly.yaml': 'convention',
      'harnesses/opencode/opencode.json': 'convention',
      '.kortix/opencode/agents/old.md': 'convention',
    });
  });

  test('a path that IS a fixed folder name (a file, symlink or gitlink named agents, skills, …) is a convention path', () => {
    const exact = ['agents', 'skills', 'workflows', 'tools', 'evals', 'prompts', 'commands', 'connectors', 'triggers', 'harnesses/opencode', '.kortix/opencode'];
    expect(classes(exact)).toEqual(Object.fromEntries(exact.map((p) => [p, 'convention'])));
    expect(exact.every((p) => isConfigPath(p))).toBe(true);
    // A longer name that only starts like one is not.
    expect(notConfig(['agents2', 'skills.md', 'tools-old', 'harnesses/opencode2'])).toEqual([]);
  });

  test('no reader needs a root yaml, a Dockerfile, or any other file that nothing names', () => {
    expect(
      notConfig([
        'team.yaml',
        'docker-compose.yml',
        'Dockerfile',
        'services/api/Dockerfile',
        'docker/base.Dockerfile',
        'README.md',
        'guides/agents/a.md',
        'src/index.ts',
        'package.json',
        '.kortix/settings.json',
        'harnesses/pi/config.json',
      ]),
    ).toEqual([]);
  });

  test('a custom manifest_path: its stem as yaml, yml or toml is the manifest, and the root kortix.yaml and kortix.yml still are', () => {
    const rules = { manifestPath: 'config/kortix.yaml' };
    expect(classes(['config/kortix.yaml', 'config/kortix.yml', 'config/kortix.toml', 'kortix.yaml', 'kortix.yml', 'kortix.toml', 'config/other.yaml'], rules)).toEqual({
      'config/kortix.yaml': 'manifest',
      'config/kortix.yml': 'manifest',
      'config/kortix.toml': 'manifest',
      'kortix.yaml': 'manifest',
      'kortix.yml': 'manifest',
      'kortix.toml': null,
      'config/other.yaml': null,
    });
    expect(configPathClass('setup/team.yml', { manifestPath: '/setup/team.toml' })).toBe('manifest');
  });

  test('matching is case-sensitive, as git paths and every config reader are', () => {
    expect(notConfig(['Agents/worker.md', 'SKILLS/notes/SKILL.md', 'agents.md', 'AGENTS.MD', 'claude.md', 'Kortix.yaml', 'KORTIX.YML'])).toEqual([]);
  });

  test('a leading / or ./ is ignored; a path that names no file or climbs has no class', () => {
    expect(classes(['/kortix.yaml', './agents/worker.md', '//skills/notes/SKILL.md'])).toEqual({
      '/kortix.yaml': 'manifest',
      './agents/worker.md': 'convention',
      '//skills/notes/SKILL.md': 'convention',
    });
    expect(notConfig(['', '/', './', 'agents/', 'agents/../README.md', 'agents/./worker.md', 'agents//worker.md'])).toEqual([]);
  });

  test('a reference and a closure file have their class; the manifest and a fixed folder win over both', () => {
    const rules: ConfigPathRules = {
      references: { files: new Set(['guides/prompts/writer.md', 'agents/x.md']), folders: ['library/research'] },
      closure: new Set(['src/lib/http.ts', 'package.json', 'guides/prompts/writer.md', 'kortix.yaml']),
    };
    expect(classes(['guides/prompts/writer.md', 'library/research/SKILL.md', 'library/researcher/SKILL.md', 'library/research', 'src/lib/http.ts', 'package.json', 'agents/x.md', 'kortix.yaml'], rules)).toEqual({
      'guides/prompts/writer.md': 'reference',
      'library/research/SKILL.md': 'reference',
      'library/researcher/SKILL.md': null,
      'library/research': null,
      'src/lib/http.ts': 'closure',
      'package.json': 'closure',
      'agents/x.md': 'convention',
      'kortix.yaml': 'manifest',
    });
  });
});

describe('isContentPath', () => {
  test('memory/ and apps/<slug>/ at any depth are content; a file directly in apps/ is not', () => {
    expect(['memory/notes.md', 'memory/kortix.yaml', 'apps/site/kortix.yaml', 'apps/site/prompts/helper.md', 'apps/site/src/lib/http.ts', '/memory/a.md'].filter((p) => !isContentPath(p))).toEqual([]);
    expect(['apps/readme.yaml', 'Memory/notes.md', 'guides/memory/a.md', 'kortix.yaml'].filter((p) => isContentPath(p))).toEqual([]);
  });

  test('a path a reader needs under memory/ or apps/<slug>/ keeps its class but is no config path', () => {
    const rules: ConfigPathRules = {
      manifestPath: 'apps/site/kortix.yaml',
      references: { files: new Set(['apps/site/prompts/helper.md', 'memory/notes/agent.md']), folders: ['memory/skills/recall'] },
      closure: new Set(['apps/site/src/lib/http.ts']),
    };
    const paths = ['apps/site/kortix.yaml', 'apps/site/prompts/helper.md', 'memory/notes/agent.md', 'memory/skills/recall/SKILL.md', 'apps/site/src/lib/http.ts'];
    expect(classes(paths, rules)).toEqual({
      'apps/site/kortix.yaml': 'manifest',
      'apps/site/prompts/helper.md': 'reference',
      'memory/notes/agent.md': 'reference',
      'memory/skills/recall/SKILL.md': 'reference',
      'apps/site/src/lib/http.ts': 'closure',
    });
    expect(notConfig(paths, rules)).toEqual([]);
  });
});

describe('levelOpensPath', () => {
  const rules: ConfigPathRules = {
    manifestPath: 'kortix.yaml',
    references: { files: new Set(['docs/agent-prompt.md']), folders: ['lib/tools'] },
  };

  test('a config path of the manifest, or a folder of config paths only, in any form', () => {
    const opened = ['kortix.yaml', '/kortix.yaml', './AGENTS.md', 'agents/b.yaml', 'skills/notes/SKILL.md', 'skills', 'skills/', 'docs/agent-prompt.md', 'lib/tools', 'lib/tools/run.ts', 'harnesses/opencode/a.json'];
    expect(opened.filter((p) => !levelOpensPath(p, rules))).toEqual([]);
  });

  test('a file the manifest does not name, a folder on the way to a config path, workspace content and the root: never', () => {
    const shut = ['docs/open.md', 'docs', 'lib', 'harnesses', 'harnesses/other.md', 'memory', 'memory/x.md', 'apps', 'apps/a', 'apps/a/index.html', 'apps/readme.md', '', '/', 'README.md'];
    expect(shut.filter((p) => levelOpensPath(p, rules))).toEqual([]);
  });

  test('the paths by name alone, when the served manifest could not be read: a referenced file stays shut', () => {
    const byName: ConfigPathRules = { manifestPath: 'kortix.yaml' };
    expect(['docs/agent-prompt.md', 'lib/tools/run.ts'].filter((p) => levelOpensPath(p, byName))).toEqual([]);
    expect(['kortix.yaml', 'agents/b.yaml', 'skills/notes/SKILL.md'].filter((p) => !levelOpensPath(p, byName))).toEqual([]);
  });
});

describe('configPathsByName', () => {
  test('a path is config by name exactly when the files hold it or it is under one of the folders, for every manifest_path', () => {
    const paths = [
      'kortix.yaml',
      'kortix.yml',
      'kortix.toml',
      'AGENTS.md',
      'CLAUDE.md',
      'agents',
      'agents/team/lead.md',
      'agentsx/a.md',
      'Agents/a.md',
      'AGENTS.md/x.md',
      'kortix.yaml/x.md',
      'skills/notes/SKILL.md',
      'harnesses/opencode/opencode.json',
      'harnesses/opencodex/a.json',
      'harnesses/pi/config.json',
      '.kortix/opencode/agents/old.md',
      '.kortix/settings.json',
      'config/kortix.yaml',
      'config/kortix.toml',
      'apps/site/kortix.yaml',
      'apps/site/kortix.yml',
      'memory/kortix.toml',
      'notes/plan.txt',
    ];
    for (const manifestPath of [null, 'kortix.yaml', 'config/kortix.yaml', 'apps/site/kortix.yaml', 'memory/kortix.toml']) {
      const { files, folders } = configPathsByName(manifestPath);
      const byName = (path: string) => files.includes(path) || folders.some((folder) => path.startsWith(`${folder}/`));
      expect({ manifestPath, differ: paths.filter((path) => byName(path) !== isConfigPath(path, { manifestPath })) }).toEqual({ manifestPath, differ: [] });
    }
  });
});

describe('configReferences', () => {
  const raw = {
    agents: {
      writer: { prompt_file: 'guides/prompts/writer.md' },
      noter: { prompt_file: 'memory/prompt.md' },
      bad: { prompt_file: '../outside.md' },
      inline: { prompt: 'Write.' },
    },
    commands: { ship: { prompt_file: './guides/commands/ship.md' } },
    skills: { research: 'library/research', escape: '/etc/skills' },
    tools: { lookup: 'lib/lookup.ts' },
    environments: { base: { dockerfile: 'docker/base.containerfile' }, plain: { image: 'ubuntu:24.04' } },
    connectors: [
      { slug: 'crm', provider: 'openapi', spec: 'specs/crm.json' },
      { slug: 'web', provider: 'openapi', spec: 'https://example.test/openapi.json' },
    ],
    evals: { nightly: { config: 'qa/nightly.yaml', tasks: 'qa/tasks' } },
  };
  const refs = configReferences(raw, ['setup/team.yaml']);

  test('collects the files and folders the merged manifest names; a URL, an absolute path and a path that climbs name nothing', () => {
    expect([...refs.files].sort()).toEqual([
      'docker/base.containerfile',
      'guides/commands/ship.md',
      'guides/prompts/writer.md',
      'lib/lookup.ts',
      'memory/prompt.md',
      'qa/nightly.yaml',
      'setup/team.yaml',
      'specs/crm.json',
    ]);
    expect([...refs.folders].sort()).toEqual(['library/research', 'qa/tasks']);
  });

  test('A4.9: the extension pi sources, the eval suites and the template dockerfiles are config too; a pi source names a module file or a package folder, so it is both', () => {
    const more = configReferences({
      extensions: { audit: { pi: 'extensions/audit.ts' }, pkg: { pi: { source: 'extensions/pkg' } }, npm: { pi: 'npm:synthetic-ext@1.0.0' } },
      evals: { nightly: { config: 'evals/job.yaml' }, inline: { tasks: ['evals/tasks'], datasets: [{ path: 'evals/data' }, { path: 'x', git_url: 'https://example.test/t.git' }] } },
      sandboxes: [{ slug: 'old', dockerfile: 'docker/old.containerfile' }],
      sandbox: { templates: [{ slug: 'older', dockerfile: 'docker/older.containerfile' }] },
    });
    expect([...more.files].sort()).toEqual(['docker/old.containerfile', 'docker/older.containerfile', 'evals/job.yaml', 'extensions/audit.ts', 'extensions/pkg']);
    expect([...more.folders].sort()).toEqual(['evals/data', 'evals/tasks', 'extensions/audit.ts', 'extensions/pkg']);
  });

  test('a manifest that names nothing adds nothing', () => {
    expect(configReferences({})).toEqual({ files: new Set(), folders: new Set() });
    expect([...configReferences({ agents: 'not a map', skills: ['x'], connectors: { a: { spec: 'x.json' } } }).files]).toEqual([]);
  });
});

describe('manifestReferences: every manifest key that names a repository file or folder (AD49)', () => {
  /** Every key the walk reads, each naming workspace content (`memory/`, `apps/<slug>/`). */
  const everyKey = {
    agents: { writer: { prompt_file: 'memory/prompts/writer.md' } },
    commands: { ship: { prompt_file: 'memory/notes.md' } },
    skills: { vault: 'memory/skills/vault', hidden: 'apps/site/skills/hidden', all: 'apps' },
    tools: { lookup: 'apps/site/x.ts' },
    environments: { base: { dockerfile: 'memory/base.containerfile' } },
    connectors: [{ slug: 'crm', provider: 'openapi', spec: 'memory/crm.json' }],
    extensions: { audit: { pi: 'memory/ext.ts' }, pkg: { pi: { source: 'apps/site/ext', extensions: ['*.ts'] } }, npm: { pi: 'npm:synthetic-ext@1.0.0' } },
    evals: {
      nightly: { config: 'memory/job.yaml' },
      inline: { tasks: ['memory/tasks', { path: 'apps/site/tasks' }], datasets: [{ path: 'memory/datasets' }, { name: 'synthetic/registry', version: '1' }] },
      remote: { tasks: [{ path: 'tasks', git_url: 'https://example.test/tasks.git' }] },
    },
    sandboxes: [{ slug: 'old', dockerfile: 'memory/old.containerfile' }],
    sandbox: { templates: [{ slug: 'older', dockerfile: 'apps/site/older.containerfile' }] },
  };
  const imports = ['memory/extra.yaml'];
  const legacy = 'memory/opencode';
  const paths = (refs: ReadonlyArray<{ path: string }>) => [...new Set(refs.map((r) => r.path))].sort();

  test('reads every key, keyed by the name of its entry: a list entry by its slug, so a reorder keeps the key', () => {
    expect(manifestReferences(everyKey, imports, legacy).map(({ key, path }) => `${key} ${path}`).sort()).toEqual([
      'agents.writer.prompt_file memory/prompts/writer.md',
      'commands.ship.prompt_file memory/notes.md',
      'connectors.crm.spec memory/crm.json',
      'environments.base.dockerfile memory/base.containerfile',
      'evals.inline.datasets memory/datasets',
      'evals.inline.tasks apps/site/tasks',
      'evals.inline.tasks memory/tasks',
      'evals.nightly.config memory/job.yaml',
      'extensions.audit.pi memory/ext.ts',
      'extensions.pkg.pi apps/site/ext',
      'imports memory/extra.yaml',
      'opencode.config_dir memory/opencode',
      'sandbox.templates.older.dockerfile apps/site/older.containerfile',
      'sandboxes.old.dockerfile memory/old.containerfile',
      'skills.all apps',
      'skills.hidden apps/site/skills/hidden',
      'skills.vault memory/skills/vault',
      'tools.lookup apps/site/x.ts',
    ]);
  });

  test('configReferences classifies every key of the same walk (A4.9): each path the walk reads, a pi source as a file and a folder', () => {
    const refs = configReferences(everyKey, imports);
    expect([...refs.files].sort()).toEqual([
      'apps/site/ext',
      'apps/site/older.containerfile',
      'apps/site/x.ts',
      'memory/base.containerfile',
      'memory/crm.json',
      'memory/ext.ts',
      'memory/extra.yaml',
      'memory/job.yaml',
      'memory/notes.md',
      'memory/old.containerfile',
      'memory/prompts/writer.md',
    ]);
    expect([...refs.folders].sort()).toEqual(['apps', 'apps/site/ext', 'apps/site/skills/hidden', 'apps/site/tasks', 'memory/datasets', 'memory/ext.ts', 'memory/skills/vault', 'memory/tasks']);
    // Every path the walk reads but the legacy folder (the git import adds that one itself), and nothing else.
    const walked = new Set(manifestReferences(everyKey, imports).map((ref) => ref.path));
    expect([...new Set([...refs.files, ...refs.folders])].sort()).toEqual([...walked].sort());
  });

  test('contentDeclarations keeps each content (key, path) pair of the walk: every path the walk reads, when each is content', () => {
    const declared = contentDeclarations(everyKey, imports, legacy);
    expect(paths(declared)).toEqual(paths(manifestReferences(everyKey, imports, legacy)));
    expect(declared.map(({ key, path }) => `${key} ${path}`)).toEqual(manifestReferences(everyKey, imports, legacy).map(({ key, path }) => `${key} ${path}`).sort());
  });

  test('a manifest that names config too declares only its content pairs; one that names no content declares nothing', () => {
    const mixed = {
      agents: { writer: { prompt_file: 'guides/writer.md' }, noter: { prompt_file: './memory/prompt.md' } },
      commands: { ship: { prompt_file: 'memory/prompt.md' } },
      skills: { research: 'library/research' },
      extensions: { audit: { pi: 'extensions/audit.ts' } },
      evals: { nightly: { config: 'evals/job.yaml' } },
    };
    expect(contentDeclarations(mixed).map(({ key, path }) => `${key} ${path}`)).toEqual(['agents.noter.prompt_file memory/prompt.md', 'commands.ship.prompt_file memory/prompt.md']);
    expect(contentDeclarations({})).toEqual([]);
    expect(contentDeclarations({ ...mixed, agents: {}, commands: {} }, ['agents/team.yaml'])).toEqual([]);
  });

  /**
   * Every string field of the manifest JSON schema that names a repository
   * path: its pattern guards a `..` segment (each repository path pattern
   * does), or its description says "repository path", "repository folder" or
   * "folder path". As `a.*.b[*].c`.
   */
  function schemaPathFields(): string[] {
    const out = new Set<string>();
    type Node = Record<string, any>;
    // `\.\.` (the repository, prompt and tool patterns, `relativePathSchema`) or `\.{1,2}` (the import pattern).
    const guardsTraversal = (node: Node) => [node.pattern, node.not?.pattern].some((p) => typeof p === 'string' && /\\\.(\\\.|\{1,2\})/.test(p));
    const saysPath = (node: Node) => typeof node.description === 'string' && /repository (path|folder)|folder path/i.test(node.description);
    const visit = (node: Node | undefined, at: string, depth: number) => {
      if (!node || typeof node !== 'object' || depth > 40) return;
      const isString = node.type === 'string' || typeof node.pattern === 'string' || typeof node.not?.pattern === 'string';
      if (isString && (guardsTraversal(node) || saysPath(node))) out.add(at.slice(1));
      for (const [name, child] of Object.entries(node.properties ?? {})) visit(child as Node, `${at}.${name}`, depth + 1);
      for (const child of Object.values(node.patternProperties ?? {})) visit(child as Node, `${at}.*`, depth + 1);
      if (node.additionalProperties && typeof node.additionalProperties === 'object') visit(node.additionalProperties, `${at}.*`, depth + 1);
      if (node.items) visit(node.items, `${at}[*]`, depth + 1);
      for (const key of ['oneOf', 'anyOf', 'allOf']) for (const child of (node[key] as Node[] | undefined) ?? []) visit(child, at, depth + 1);
    };
    visit(KORTIX_JSON_SCHEMA as Node, '', 0);
    return [...out].sort();
  }

  /** The path fields no config reader reads, each with why. A field here is never a config declaration. */
  const NOT_CONFIG: Record<string, string> = {
    'apps.*.path': 'an App source folder: workspace content by design',
    'apps.*.dockerfile': 'an App build file: workspace content by design',
    'apps.*.root': 'an App source folder: workspace content by design',
    'apps.*.output_dir': 'an App build output: workspace content by design',
    'extensions.*.opencode': 'deprecated: selects nothing, every session runs pi',
    'spaces.*.tabs[*].path': 'the Files folder a Space tab opens: no reader loads it as config',
  };

  /** A manifest with `value` at schema field `field` (`a.*.b[*].c`): each `*` an entry named `sentinel`, each `[*]` a one-entry list. */
  function at(field: string, value: string): Record<string, unknown> {
    const segments = field.replace(/\[\*\]/g, '.[]').split('.');
    const build = (rest: string[]): unknown => {
      if (rest.length === 0) return value;
      const [head, ...tail] = rest;
      if (head === '[]') return [build(tail)];
      return { [head === '*' ? 'sentinel' : head!]: build(tail) };
    };
    return build(segments) as Record<string, unknown>;
  }

  test('the schema-driven pin: the walk reads every repository path field of the manifest schema but the ones NOT_CONFIG names', async () => {
    const fields = schemaPathFields();
    // The exclusions are real fields: a renamed field cannot hide behind a stale entry.
    expect(Object.keys(NOT_CONFIG).filter((field) => !fields.includes(field))).toEqual([]);
    const missed: string[] = [];
    for (const field of fields.filter((f) => !(f in NOT_CONFIG))) {
      const sentinel = `memory/sentinel/${field.replace(/[^a-z0-9]+/gi, '-')}.yaml`;
      const raw = at(field, sentinel);
      // Imports reach the walk as the files the real resolver reads for them.
      let importFiles: string[] = [];
      if (field.startsWith('imports')) {
        const read: string[] = [];
        const resolved = await resolveManifestImports({ path: 'kortix.yaml', raw, revision: null }, {
          list: async (path) => [{ path: path.replace(/\/$/, ''), revision: null }],
          read: async (path) => (read.push(path), 'skills: {}\n'),
        });
        importFiles = resolved.files.slice(1).map((file) => file.path);
        expect(read).toEqual([sentinel]);
      }
      if (!manifestReferences(raw, importFiles).some((ref) => ref.path === sentinel)) missed.push(field);
    }
    expect(missed).toEqual([]);
    // The fields the schema names today, so a reader of this test sees what the pin covers.
    expect(fields.filter((f) => !(f in NOT_CONFIG))).toEqual([
      'agents.*.prompt_file',
      'commands.*.prompt_file',
      'connectors[*].spec',
      'environments.*.dockerfile',
      'evals.*.config',
      'evals.*.datasets[*].path',
      'evals.*.tasks[*].path',
      'extensions.*.pi',
      'extensions.*.pi.source',
      'imports[*]',
      'sandbox.templates[*].dockerfile',
      'sandboxes[*].dockerfile',
      'skills.*',
      'tools.*',
    ]);
  });

  test('the eval reader names no repository path the walk misses', () => {
    for (const suite of readEvalSuites(everyKey.evals)) {
      const named = [suite.configPath, ...[...((suite.config.tasks as Array<{ path?: string; git_url?: string }> | undefined) ?? []), ...((suite.config.datasets as Array<{ path?: string; git_url?: string }> | undefined) ?? [])].filter((s) => !s.git_url).map((s) => s.path)].filter((p): p is string => !!p);
      const walked = manifestReferences({ evals: { [suite.name]: (everyKey.evals as Record<string, unknown>)[suite.name] } }).map((ref) => ref.path);
      expect({ suite: suite.name, missed: named.filter((path) => !walked.includes(path)) }).toEqual({ suite: suite.name, missed: [] });
    }
  });
});

describe('spellings: the walk records a value as the readers open it, and names every value not written that way (Strix round 4)', () => {
  /** `v` at every key the walk reads; `imports` as the root declares it. */
  const everyKeyAt = (v: string) => ({
    imports: [v],
    agents: { writer: { prompt_file: v } },
    commands: { ship: { prompt_file: v } },
    skills: { vault: v },
    tools: { lookup: v },
    environments: { base: { dockerfile: v } },
    connectors: [{ slug: 'crm', provider: 'openapi', spec: v }],
    extensions: { audit: { pi: v }, pkg: { pi: { source: v } } },
    evals: { nightly: { config: v }, inline: { tasks: [v], datasets: [{ path: v }] } },
    sandboxes: [{ slug: 'old', dockerfile: v }],
    sandbox: { templates: [{ slug: 'older', dockerfile: v }] },
  });
  /** The keys of {@link everyKeyAt} but `imports`: the walk reads imports as the files the resolver opened. */
  const KEYS = [
    'agents.writer.prompt_file',
    'commands.ship.prompt_file',
    'connectors.crm.spec',
    'environments.base.dockerfile',
    'evals.inline.datasets',
    'evals.inline.tasks',
    'evals.nightly.config',
    'extensions.audit.pi',
    'extensions.pkg.pi',
    'sandbox.templates.older.dockerfile',
    'sandboxes.old.dockerfile',
    'skills.vault',
    'tools.lookup',
  ];
  /** Spellings both stores open as `memory/notes.md`: empty and `.` segments dropped (`normalizeTreePath`, `volumeReadPath`). */
  const DROPPED = ['memory//notes.md', './memory/notes.md', 'memory/./notes.md', 'memory/notes.md/', './/memory///./notes.md'];
  /** Spellings no store opens (a leading `/`, a `..` segment): pi and the release builder resolve them (`./` + the value, `posix.normalize`). */
  const NO_STORE = ['/memory/notes.md', 'docs/../memory/notes.md'];
  /** Spellings a store opens as written, where a URL decoder, a `\` separator or the release builder (`?`, `#`) reads another name. */
  const LITERAL = ['memory\\notes.md', 'memory%2Fnotes.md', 'memory/notes.md?raw=1', 'memory/notes.md#top'];

  test('canonicalTreePath, the one normalizer of the stores, drops empty and `.` segments and nothing else', () => {
    expect(DROPPED.map(canonicalTreePath)).toEqual(DROPPED.map(() => 'memory/notes.md'));
    expect(LITERAL.map(canonicalTreePath)).toEqual(LITERAL);
    expect(canonicalTreePath('docs/../memory/notes.md')).toBe('docs/../memory/notes.md');
    expect(['', '/', './', './/.'].map(canonicalTreePath)).toEqual(['', '', '', '']);
  });

  test.each(DROPPED)('%j: the walk records memory/notes.md at every key, with the value as written', (v) => {
    const refs = manifestReferences(everyKeyAt(v));
    expect(refs.map(({ key, path }) => `${key} ${path}`).sort()).toEqual(KEYS.map((key) => `${key} memory/notes.md`));
    expect(refs.every((ref) => ref.value === v)).toBe(true);
    expect(openedPath(v)).toBe('memory/notes.md');
    // So the content rule sees it: memory/notes.md is content.
    expect(contentDeclarations(everyKeyAt(v)).length).toBe(KEYS.length);
  });

  test('a value with space around it: recorded trimmed, as safeRepoPath and the Dockerfile reader trim it', () => {
    expect(openedPath(' memory/notes.md ')).toBe('memory/notes.md');
    expect(manifestReferences(everyKeyAt(' memory/notes.md')).map((ref) => ref.path)).toEqual(KEYS.map(() => 'memory/notes.md'));
  });

  test.each(NO_STORE)('%j: no store opens it, so the walk records nothing (the spelling rule refuses it when new)', (v) => {
    expect(openedPath(v)).toBeNull();
    expect(manifestReferences(everyKeyAt(v))).toEqual([]);
  });

  test.each(LITERAL)('%j: recorded as written, as the stores open it', (v) => {
    expect(openedPath(v)).toBe(v);
    expect(manifestReferences(everyKeyAt(v)).map((ref) => ref.path)).toEqual(KEYS.map(() => v));
  });

  test.each([...DROPPED, ' memory/notes.md', ...NO_STORE, ...LITERAL, 'memory/notes.md\u0007'])('%j: misspelledReferences names it at every key, the declared import too', (v) => {
    // An import of a folder may end in one `/` (manifest-schema IMPORT_PATH_PATTERN): `memory/notes.md/` is an import's own spelling.
    const keys = [...KEYS, ...(v === 'memory/notes.md/' ? [] : ['imports'])].sort();
    expect(misspelledReferences(everyKeyAt(v)).map(({ key, value }) => `${key} ${value}`).sort()).toEqual(keys.map((key) => `${key} ${v}`));
  });

  test('a canonical value, a URL, an npm: or other scheme source, a remote or registry eval source and a folder import are not misspelled', () => {
    const raw = {
      ...everyKeyAt('memory/notes.md'),
      imports: ['agents/', 'memory/extra.yaml'],
      connectors: [{ slug: 'crm', provider: 'openapi', spec: 'memory/crm.json' }, { slug: 'web', provider: 'openapi', spec: 'https://example.test/openapi.json' }],
      extensions: { npm: { pi: 'npm:synthetic-ext@1.0.0' }, git: { pi: { source: 'git:example.test/ext' } } },
      evals: { remote: { tasks: [{ path: '/x/../y', git_url: 'https://example.test/tasks.git' }] }, registry: { datasets: [{ name: 'synthetic/registry', version: '1' }] }, inline: { tasks: 'team/v1..2' } },
    };
    expect(misspelledReferences(raw)).toEqual([]);
    expect(misspelledReferences({})).toEqual([]);
  });

  test('isCanonicalPath: written from the repository root with no empty, `.` or `..` segment, no `\\`, no percent-encoded byte, no `?` or `#`, no control character, no space around it', () => {
    const yes = ['memory/notes.md', 'skills/research', 'a b/c d.md', 'team/v1..2.yaml', 'x'];
    const no = ['', ' x', 'x ', '/x', 'x/', 'x//y', './x', 'x/./y', '.', '..', '../x', 'x/..', 'x\\y', 'x%2Fy', 'x%2fy', 'x?y', 'x#y', 'x\u0000y', 'x\ny'];
    expect(yes.filter((v) => !isCanonicalPath(v))).toEqual([]);
    expect(no.filter((v) => isCanonicalPath(v))).toEqual([]);
    expect([isCanonicalPath('agents/', true), isCanonicalPath('agents//', true), isCanonicalPath('/', true), isCanonicalPath('agents/', false)]).toEqual([true, false, false, false]);
  });

  test('isCanonicalPath refuses exactly the control characters a config path may not hold (CONFIG_PATH_CONTROL_CHARACTER)', () => {
    const differ: string[] = [];
    for (let code = 0; code <= 0x2fff; code += 1) {
      const ch = String.fromCodePoint(code);
      if ('/\\?#%. '.includes(ch)) continue;
      if (isCanonicalPath(`a${ch}b`) === CONFIG_PATH_CONTROL_CHARACTER.test(ch)) differ.push(code.toString(16));
    }
    expect(differ).toEqual([]);
  });

  test.each([...DROPPED, ' memory/notes.md', ...NO_STORE, ...LITERAL, 'memory/notes.md\u0007'])(
    '%j: the manifest validator reports every value misspelledReferences names (Drive-style Access Plan A7.8)',
    (v) => {
      const issues = validateManifest(everyKeyAt(v)).issues;
      // The validator names a value by its issue path (`connectors[0].spec`), the walk by entry name; it checks
      // `sandbox.templates` after its in-memory rewrite to `environments`, as every other check of that key.
      const issuePath = new Map<string, string>([['imports', 'imports[0]']]);
      walkRepositoryPaths(everyKeyAt(v), (key, _value, _folder, at) => issuePath.set(key, at));
      issuePath.set('sandbox.templates.older.dockerfile', 'environments.older.dockerfile');
      const reported = ({ key }: { key: string }) => issues.some((i) => i.path === issuePath.get(key) && (i.severity === 'error' || i.newOnly));
      expect(misspelledReferences(everyKeyAt(v)).filter((ref) => !reported(ref))).toEqual([]);
    },
  );
});

describe('the text of a command the config runs is no boundary (A4.9, decision AD54)', () => {
  /** A manifest with `command` at every command key: a program agent's `run`, each setup step and its `cwd`, `config_validator`, the entrypoints. */
  const everyCommand = (command: string, cwd: string) => ({
    agents: { prog: { run: command, workspace: { setup: [command, { run: command, cwd }] } } },
    config_validator: command,
    environments: { base: { entrypoint: command, setup: [command, { run: command, cwd }] } },
    sandboxes: [{ slug: 'old', entrypoint: command }],
    sandbox: { templates: [{ slug: 'older', entrypoint: command }] },
  });

  test.each([
    ['a script under memory/', 'bash memory/run.sh'],
    ['the Drive mount', 'cat /drives/team/plan.md'],
    ['a quoted command string', 'bash -c "cat memory/x"'],
    ['a variable', 'cat $PWD/memory/x'],
  ])('%s at every command key, a cwd in content: no declaration, no reference', (_name, command) => {
    const raw = everyCommand(command, 'apps/site');
    expect(contentDeclarations(raw)).toEqual([]);
    expect(manifestReferences(raw)).toEqual([]);
    expect(configReferences(raw)).toEqual({ files: new Set(), folders: new Set() });
  });

  test('namesContent: content files and folders, a folder of content, and the Drive mount', () => {
    expect(['memory', 'memory/x', 'apps/site', 'apps/site/x', '/drives', '/drives/a/b'].filter((p) => !namesContent(p, true))).toEqual([]);
    expect(['apps', 'scripts', 'apps/readme.md', '/drive', 'drives/x'].filter((p) => namesContent(p, false))).toEqual([]);
  });

  /**
   * Every string field of the manifest JSON schema the box runs as a shell
   * command or in whose folder it runs one: named `run`, `entrypoint`, `cwd`,
   * `config_validator`, `command` or `*_command`, or a string step of a
   * `setup` list. As `a.*.b[*].c`.
   */
  function schemaCommandFields(): string[] {
    const out = new Set<string>();
    type Node = Record<string, any>;
    const visit = (node: Node | undefined, at: string, depth: number) => {
      if (!node || typeof node !== 'object' || depth > 40) return;
      const isString = node.type === 'string' || (node.type === 'array' && node.items?.type === 'string');
      const name = at.split('.').pop() ?? '';
      if (isString && (/^(run|entrypoint|cwd|config_validator|command|\w+_command)$/.test(name) || /^setup\[\*\]$/.test(name))) out.add(at.slice(1));
      for (const [key, child] of Object.entries(node.properties ?? {})) visit(child as Node, `${at}.${key}`, depth + 1);
      for (const child of Object.values(node.patternProperties ?? {})) visit(child as Node, `${at}.*`, depth + 1);
      if (node.additionalProperties && typeof node.additionalProperties === 'object') visit(node.additionalProperties, `${at}.*`, depth + 1);
      if (node.items) visit(node.items, `${at}[*]`, depth + 1);
      for (const key of ['oneOf', 'anyOf', 'allOf']) for (const child of (node[key] as Node[] | undefined) ?? []) visit(child, at, depth + 1);
    };
    visit(KORTIX_JSON_SCHEMA as Node, '', 0);
    return [...out].sort();
  }

  /**
   * Where each command field runs. AD54 holds only while each runs in a box
   * under that box's own view, never in the API process, the worker or the
   * compile: a new command field fails the pin below until its executor is
   * named here.
   */
  const COMMAND_EXECUTORS: Record<string, string> = {
    'agents.*.run': 'the session box: kortixd harness/pi/program.ts, `bash -c` in the agent shell',
    'agents.*.workspace.setup[*]': 'the session box: kortixd harness/shared/workspace-setup.ts, a login shell',
    'agents.*.workspace.setup[*].run': 'the session box: kortixd harness/shared/workspace-setup.ts, a login shell',
    'agents.*.workspace.setup[*].cwd': 'the folder a setup step runs in, in the session box (workspace-setup.ts)',
    config_validator: "the saving person's own session box: projects/git/workspace-validator.ts `box.exec`; the git store only, a volume save runs none",
    'environments.*.entrypoint': "the boot command of each box made from the environment's image: snapshots/builder.ts, providers/platinum.ts",
    'environments.*.setup[*]': 'the session box: kortixd harness/shared/workspace-setup.ts, a login shell',
    'environments.*.setup[*].run': 'the session box: kortixd harness/shared/workspace-setup.ts, a login shell',
    'environments.*.setup[*].cwd': 'the folder a setup step runs in, in the session box (workspace-setup.ts)',
    'sandbox.templates[*].entrypoint': 'a deprecated spelling of environments.*.entrypoint',
    'sandboxes[*].entrypoint': 'a deprecated spelling of environments.*.entrypoint',
    'apps.*.command': "the App's own machine, which runs the App's source: workspace content by design",
    'apps.*.install_command': "the App's image build, from the App's source: workspace content by design",
    'apps.*.build_command': "the App's image build, from the App's source: workspace content by design",
    'apps.*.deploy.release_command': "a one-off machine of the App's release: apps/machines.ts",
  };

  test('the schema-driven pin: every command field of the manifest schema names where it runs (COMMAND_EXECUTORS)', () => {
    expect(schemaCommandFields()).toEqual(Object.keys(COMMAND_EXECUTORS).sort());
  });

  test('BOX_COMMAND_KEYS is every command field that runs in a box: the schema\'s but an App\'s own, and sandbox.on_boot', () => {
    const fields = schemaCommandFields().filter((field) => !field.startsWith('apps.'));
    const keys = fields.map((field) => field.replace(/\.setup\[\*\].*$/, '.setup').replaceAll('[*]', '.*'));
    expect([...new Set([...keys, 'sandbox.on_boot'])].sort()).toEqual([...BOX_COMMAND_KEYS].sort());
  });

  test('boxCommandKeys: each key that is set, whatever its shape; a blank or empty one and an App command are none', () => {
    expect(boxCommandKeys({ ...everyCommand('x', 'y'), sandbox: { on_boot: 'x', templates: [{ slug: 'a', entrypoint: 'x' }] } })).toEqual([...BOX_COMMAND_KEYS]);
    expect(boxCommandKeys({ environments: { base: { setup: 'pnpm i' } }, agents: { a: { run: { odd: true } } } })).toEqual(['agents.*.run', 'environments.*.setup']);
    expect(boxCommandKeys({ sandbox: { on_boot: '  ' }, environments: { base: { setup: [], entrypoint: null }, none: null }, agents: { a: { workspace: 'branch' } }, apps: { site: { command: ['x'], build_command: 'x' } } })).toEqual([]);
  });
});
