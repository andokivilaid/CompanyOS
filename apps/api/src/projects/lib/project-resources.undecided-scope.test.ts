/**
 * When a config cannot decide the agent and skill scope, and what the scope
 * then answers: the head config's declarations (`headDeclaredResources`), the
 * declarations of one merged manifest document (`scopeDeclarations`), and the
 * denier of a scope that fails closed (`failClosedDenier`).
 */
import { describe, expect, test } from 'bun:test';
import { MANIFEST_IMPORTS_KEY, MANIFEST_SYNTAX_ISSUE_PATH } from '@kortix/manifest-schema';
import type { ConfigRefReader } from '../config-source';
import { kortixSkillsBesides, LEGACY_SYNTAX_ISSUE_PATH, loadRepoConfigSummary } from '../git/config';
import { ManifestRefNotFoundError } from '../git/files';
import type { ProjectConfigSummary } from '../git/types';
import { failClosedDenier } from './project-resources';
import { headDeclaredResources, scopeDeclarations, UndecidedScopeError } from './resource-config-at';

type State = ProjectConfigSummary['manifest_health']['state'];

/** A head config at `state`, with `manifest` and one error issue at each of `errorPaths`. */
function config(state: State, manifest: Record<string, unknown>, errorPaths: string[] = []) {
  const issues = errorPaths.map((path) => ({ path, message: 'synthetic', severity: 'error' as const }));
  return { manifest, manifest_health: { path: 'kortix.yaml', state, errors: issues.length, warnings: 0, issues } };
}

const WRITER = { prompt_file: 'agents/writer.md' };

describe('headDeclaredResources: a head config that cannot decide the scope throws', () => {
  test.each(['unreadable', 'restricted', 'repository_disconnected'] as State[])('the manifest was not read: %s', (state) => {
    expect(() => headDeclaredResources(config(state, {}))).toThrow(UndecidedScopeError);
  });

  test('imports that do not resolve: the loader read the root file alone', () => {
    expect(() => headDeclaredResources(config('issues', { agents: { editor: {} } }, [MANIFEST_IMPORTS_KEY]))).toThrow(UndecidedScopeError);
  });

  test('a legacy file that does not convert: the loader read an empty manifest', () => {
    expect(() => headDeclaredResources(config('issues', {}, [LEGACY_SYNTAX_ISSUE_PATH]))).toThrow(UndecidedScopeError);
  });

  test('a manifest that does not parse, with no version that parses read', () => {
    expect(() => headDeclaredResources(config('issues', {}, [MANIFEST_SYNTAX_ISSUE_PATH]))).toThrow(UndecidedScopeError);
  });

  test('a declaration whose file cannot be read', () => {
    expect(() => headDeclaredResources(config('ok', { agents: ['writer'] }))).toThrow(UndecidedScopeError);
  });

  test('the ref the manifest was read at does not resolve: "missing" is no answer there', () => {
    expect(() => headDeclaredResources({ ...config('missing', {}), signals: { manifest: false, refResolved: false } })).toThrow(UndecidedScopeError);
  });
});

describe('headDeclaredResources: a head config that decides the scope', () => {
  test('no manifest declares the Kortix skills alone', () => {
    expect(headDeclaredResources(config('missing', {}))).toEqual({ agents: [], skills: kortixSkillsBesides([]) });
  });

  test('every declared agent counts, whatever the validator says of it, and each skill keeps its folder', () => {
    const manifest = {
      agents: { writer: { ...WRITER, connectors_required: ['github'] }, 'Not A Name': { prompt_file: 'agents/other.md' }, editor: null, plain: {} },
      skills: { notes: 'skills/notes' },
    };
    expect(headDeclaredResources(config('issues', manifest, ['agents.writer', 'agents.Not A Name']))).toEqual({
      agents: [
        { name: 'writer', path: 'agents/writer.md' },
        { name: 'Not A Name', path: 'agents/other.md' },
        { name: 'editor', path: null },
        { name: 'plain', path: null },
      ],
      skills: [{ name: 'notes', path: 'skills/notes/SKILL.md' }, ...kortixSkillsBesides([{ name: 'notes' }])],
    });
  });

  test('a manifest that does not parse decides it by the last version that parses', () => {
    expect(headDeclaredResources(config('issues', { agents: { writer: WRITER } }, [MANIFEST_SYNTAX_ISSUE_PATH])).agents).toEqual([{ name: 'writer', path: 'agents/writer.md' }]);
  });

  test('a ref that resolves and holds no manifest declares nothing', () => {
    expect(headDeclaredResources({ ...config('missing', {}), signals: { manifest: false, refResolved: true } }).agents).toEqual([]);
  });

  test('a legacy conversion: the scope keeps the OpenCode folder the manifest names', () => {
    const converted = { ...config('issues', { agents: { writer: WRITER } }), legacy_opencode_dir: 'custom/oc' };
    expect(headDeclaredResources(converted)).toEqual({ agents: [{ name: 'writer', path: 'agents/writer.md' }], skills: kortixSkillsBesides([]), opencodeDir: 'custom/oc' });
  });
});

describe('loadRepoConfigSummary: a ref that does not resolve is not a ref with no manifest', () => {
  const project = { projectId: '00000000-0000-4000-a000-000000000001', repoUrl: 'git://stub', defaultBranch: 'main', manifestPath: 'kortix.yaml' };
  /** A store whose manifest read answers `read`. */
  const reader = (read: () => Promise<unknown>) => ({ readManifestFile: read, prefetchFiles: async () => {}, listFiles: async () => [] }) as unknown as ConfigRefReader;
  const refGone = reader(async () => { throw new ManifestRefNotFoundError('main'); });

  test('the live read: the health says "missing", and the signals say the ref did not resolve', async () => {
    const config = await loadRepoConfigSummary(project as never, [], 'main', { reader: refGone });
    expect([config.manifest_health.state, config.signals.refResolved]).toEqual(['missing', false]);
  });

  test('a saved summary build fails: it never records "no manifest" for a ref that does not resolve', async () => {
    await expect(loadRepoConfigSummary(project as never, [], 'main', { strict: true, reader: refGone })).rejects.toBeInstanceOf(ManifestRefNotFoundError);
  });

  test('a ref that resolves and holds no manifest: "missing", and the ref resolved', async () => {
    for (const strict of [false, true]) {
      const config = await loadRepoConfigSummary(project as never, [], 'main', { strict, reader: reader(async () => null) });
      expect([strict, config.manifest_health.state, config.signals.refResolved]).toEqual([strict, 'missing', true]);
    }
  });
});

describe('scopeDeclarations: a declaration whose file cannot be read throws', () => {
  test.each([
    ['`agents` is a list', { agents: ['writer'] }],
    ['`agents` is text', { agents: 'writer' }],
    ['an agent block is a list', { agents: { writer: ['agents/writer.md'] } }],
    ['an agent block is text', { agents: { writer: 'agents/writer.md' } }],
    ['a `prompt_file` is not text', { agents: { writer: { prompt_file: 7 } } }],
    ['`skills` is a list', { skills: ['skills/notes'] }],
    ['a skill folder is not text', { skills: { notes: { path: 'skills/notes' } } }],
    ['a skill folder is empty', { skills: { notes: '' } }],
    ['a skill folder is the repository root', { skills: { notes: './' } }],
  ] as Array<[string, Record<string, unknown>]>)('%s', (_, raw) => {
    expect(() => scopeDeclarations(raw)).toThrow(UndecidedScopeError);
  });

  test('absent or null registries declare nothing, and a blank or null `prompt_file` is no file', () => {
    expect(scopeDeclarations({})).toEqual({ agents: [], skills: [] });
    expect(scopeDeclarations({ agents: null, skills: null })).toEqual({ agents: [], skills: [] });
    expect(scopeDeclarations({ agents: { writer: { prompt_file: '  ' }, editor: { prompt_file: null } } }).agents).toEqual([
      { name: 'writer', path: null },
      { name: 'editor', path: null },
    ]);
  });
});

describe('failClosedDenier: every path is denied but a manifest file at the repository root', () => {
  test('the root manifest files stay readable; every other path is denied', () => {
    const denier = failClosedDenier('kortix.yaml');
    for (const path of ['kortix.yaml', 'kortix.yml', 'kortix.toml', './kortix.yaml', '/kortix.yaml']) expect([path, denier.isDenied(path)]).toEqual([path, false]);
    for (const path of ['README.md', 'docs/kortix.yaml', 'agents/writer.md', 'shared/team.yaml', 'kortix.json']) expect([path, denier.isDenied(path)]).toEqual([path, true]);
  });

  test('an archive of the repository or of a folder is refused; the manifest file alone is not', () => {
    const denier = failClosedDenier('kortix.yaml');
    expect([denier.containsDenied(''), denier.containsDenied('docs'), denier.containsDenied('kortix.yaml')]).toEqual([true, true, false]);
  });

  test('a manifest path below the repository root is denied too: a skill folder can hold it', () => {
    const denier = failClosedDenier('config/kortix.yaml');
    expect([denier.isDenied('config/kortix.yaml'), denier.isDenied('kortix.yaml')]).toEqual([true, true]);
    expect(failClosedDenier(null).isDenied('kortix.yaml')).toBe(false);
  });
});
