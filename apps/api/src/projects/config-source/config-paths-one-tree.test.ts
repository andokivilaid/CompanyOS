/**
 * Path classes with the flag `config_one_tree` (one-tree plan, P1): every
 * path of the repository but `memory/` lives on the config volume. A path no
 * config reader reads has the class `tree`: stored and shared like config,
 * never shipped in a config release (`isRuntimeConfigPath`).
 */
import { describe, expect, test } from 'bun:test';
import { configPathClass, isConfigPath, isContentPath, isRuntimeConfigPath, levelOpensPath, type ConfigPathRules } from './config-paths';

const oneTree: ConfigPathRules = { manifestPath: 'kortix.yaml', oneTree: true };
const split: ConfigPathRules = { manifestPath: 'kortix.yaml' };

const treePaths = ['apps/site/index.ts', 'apps/site/package.json', 'scripts/sync.py', 'docs/open.md', 'README.md', '.gitignore', 'compliance/evidence/2026/q4.json'];
const runtimePaths = ['kortix.yaml', 'AGENTS.md', 'agents/sales.yaml', 'skills/notes/SKILL.md', 'tools/search.ts', 'triggers/nightly.yaml'];

describe('one tree: every path but memory/ is on the volume', () => {
  test('a path no config reader reads has the class `tree`; a config path keeps its class', () => {
    expect(Object.fromEntries(treePaths.map((p) => [p, configPathClass(p, oneTree)]))).toEqual(Object.fromEntries(treePaths.map((p) => [p, 'tree'])));
    expect(configPathClass('agents/sales.yaml', oneTree)).toBe('convention');
    expect(configPathClass('kortix.yaml', oneTree)).toBe('manifest');
  });

  test('memory/ is the only content; apps/<slug>/ is not content any more', () => {
    expect(isContentPath('memory/notes.md', oneTree)).toBe(true);
    expect(isContentPath('apps/site/index.ts', oneTree)).toBe(false);
    expect(configPathClass('memory/notes.md', oneTree)).toBeNull();
    expect(isConfigPath('memory/notes.md', oneTree)).toBe(false);
  });

  test('isConfigPath (what the volume holds) is true for every tree path; isRuntimeConfigPath (what a release ships) only for config', () => {
    expect(treePaths.filter((p) => !isConfigPath(p, oneTree))).toEqual([]);
    expect(treePaths.filter((p) => isRuntimeConfigPath(p, oneTree))).toEqual([]);
    expect(runtimePaths.filter((p) => !isRuntimeConfigPath(p, oneTree))).toEqual([]);
  });

  test('a level opens every tree path and folder, and never memory/', () => {
    expect(['apps/site/index.ts', 'apps/site', 'apps', 'scripts', 'README.md'].filter((p) => !levelOpensPath(p, oneTree))).toEqual([]);
    expect(levelOpensPath('memory', oneTree)).toBe(false);
    expect(levelOpensPath('memory/notes.md', oneTree)).toBe(false);
  });

  test('an empty or root path has no class', () => {
    expect(configPathClass('', oneTree)).toBeNull();
    expect(levelOpensPath('', oneTree)).toBe(false);
  });
});

describe('the flag off keeps the split exactly', () => {
  test('a tree path has no class, is no config path, and no level opens it; apps/<slug>/ stays content', () => {
    expect(treePaths.filter((p) => configPathClass(p, split) !== null)).toEqual([]);
    expect(treePaths.filter((p) => isConfigPath(p, split))).toEqual([]);
    expect(treePaths.filter((p) => levelOpensPath(p, split))).toEqual([]);
    expect(isContentPath('apps/site/index.ts', split)).toBe(true);
    expect(isContentPath('apps/site/index.ts')).toBe(true);
  });

  test('isRuntimeConfigPath equals isConfigPath with the flag off', () => {
    for (const p of [...treePaths, ...runtimePaths, 'memory/x.md']) expect(isRuntimeConfigPath(p, split)).toBe(isConfigPath(p, split));
  });
});
