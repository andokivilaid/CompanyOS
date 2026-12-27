import { describe, expect, test } from 'bun:test';
import { destinationOf, planMoves, type MoveRules } from './paths';

const rules: MoveRules = { maxBytes: 100, isConfig: (path) => path.startsWith('agents/'), exportable: (path) => !path.includes('.git/') };
const files = (...paths: string[]) => paths.map((drivePath) => ({ drivePath, size: drivePath.includes('big') ? 101 : 1 }));
const plan = (paths: string[], held: string[] = [], links: string[] = []) => planMoves(files(...paths), links, new Set(held), rules);

describe('where a file of /Project goes', () => {
  test('memory stays in Files, app source and every other path go to their repository path', () => {
    expect(destinationOf('/Project/Memory/a/b.md')).toEqual({ store: 'files', path: '/Memory/a/b.md' });
    expect(destinationOf('/Project/Memory')).toEqual({ store: 'files', path: '/Memory' });
    expect(destinationOf('/Project/Apps/shop/index.ts')).toEqual({ store: 'config', path: 'apps/shop/index.ts' });
    expect(destinationOf('/Project/docs/a.md')).toEqual({ store: 'config', path: 'docs/a.md' });
    expect(destinationOf('/Project')).toEqual({ store: 'config', path: '' });
    expect(destinationOf('/Projects/a')).toBeNull();
  });

  test('Apps and apps claim one path: both sources are named, in one order', () => {
    const { config } = plan(['/Project/apps/shop/a.ts', '/Project/Apps/shop/a.ts', '/Project/apps/README.md']);
    expect(config.map((c) => [c.path, c.sources.map((s) => s.drivePath)])).toEqual([
      ['apps/README.md', ['/Project/apps/README.md']],
      ['apps/shop/a.ts', ['/Project/Apps/shop/a.ts', '/Project/apps/shop/a.ts']],
    ]);
  });

  test('a file the volume holds is compared, never written over unseen', () => {
    expect(plan(['/Project/docs/a.md'], ['docs/a.md']).config).toMatchObject([{ path: 'docs/a.md', held: true }]);
  });

  test('a file that has no place is named with the reason', () => {
    const { leftOut, config } = plan(['/Project/big.bin', '/Project/memory/x.md', '/Project/agents/new.yaml', '/Project/a/.git/config', '/Project/ok.md'], [], ['/Project/link']);
    expect(leftOut).toEqual([
      { drivePath: '/Project/a/.git/config', reason: 'path_rejected' },
      { drivePath: '/Project/agents/new.yaml', reason: 'config_path' },
      { drivePath: '/Project/big.bin', reason: 'too_large' },
      { drivePath: '/Project/link', reason: 'symlink' },
      { drivePath: '/Project/memory/x.md', reason: 'memory_path' },
    ]);
    expect(config.map((c) => c.path)).toEqual(['ok.md']);
  });

  test('a config file the volume holds too is compared, not left out', () => {
    expect(plan(['/Project/agents/new.yaml'], ['agents/new.yaml'])).toMatchObject({ leftOut: [], config: [{ held: true }] });
  });

  test('a file and a folder at one path clash', () => {
    expect(plan(['/Project/Apps/shop', '/Project/apps/shop/a.ts']).clashes).toEqual(['apps/shop']);
    expect(plan(['/Project/docs'], ['docs/a.md']).clashes).toEqual(['docs']);
    // What the volume held before is not the move's.
    expect(plan(['/Project/x.md'], ['y', 'y/z']).clashes).toEqual([]);
  });
});
