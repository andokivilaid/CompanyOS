/**
 * Integration test (real Postgres, a local git repository, Platinum faked at
 * `fetch`): symlinks of the repository at `config-volume-import.ts --switch`.
 * Files has no links. One that leads to files that all move is named in
 * `left_out` and stops nothing; any other one stops the switch.
 */
import { describe, expect, test } from 'bun:test';

const { installOneTreeSuite, CONFIG } = await import('./helpers/one-tree-switch');
const { gitWorkspace, OTHER } = await import('./helpers/config-switch');
const { commitLink, dryThenReal } = await import('./helpers/config-switch-batch');

installOneTreeSuite('integration-config-switch-links');

const SKILLS = { '.agents/skills/report/SKILL.md': '---\nname: report\ndescription: synthetic\n---\n', '.agents/skills/report/run.sh': 'echo hi\n' };
const ALL = { ...CONFIG, ...OTHER, ...SKILLS };

async function linked(links: Record<string, string>) {
  const ws = await gitWorkspace(ALL);
  for (const [path, target] of Object.entries(links)) commitLink(ws, path, target);
  return ws;
}

describe('--switch: a symlink that repeats files that move', () => {
  const REPEATS = {
    '.claude/skills': '../.agents/skills',
    'docs/manifest.yaml': '../kortix.yaml',
    // Through another link, and to another link.
    'docs/report': '../.claude/skills/report',
    'docs/again': 'report',
  };
  const leftOut = Object.keys(REPEATS).sort().map((path) => ({ path, reason: 'symlink' }));

  test('it is named and does not stop the switch', async () => {
    const done = await dryThenReal(await linked(REPEATS));
    expect(done).toMatchObject({ state: 'switched', refusals: [] });
    expect(done.left_out.toSorted((a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : 1))).toEqual(leftOut);
  });

  test('nor the move to one tree', async () => {
    expect(await dryThenReal(await linked({ '.claude/skills': '../.agents/skills' }), { oneTree: true })).toMatchObject({ state: 'switched', refusals: [], left_out: [{ path: '.claude/skills' }] });
  });
});

describe('--switch: a symlink that leads anywhere else stops it', () => {
  const STOPS = {
    'docs/absolute': '/etc/hosts',
    'docs/gone.md': 'missing.md',
    'docs/loop': 'loop',
    'docs/outside': '../../elsewhere',
    // Back into the repository by the name of its own checkout: another checkout has another name.
    'docs/around.md': '../../seed/README.md',
  };

  test('out of the repository, to nothing, to itself', async () => {
    const refused = await dryThenReal(await linked({ ...STOPS, '.claude/skills': '../.agents/skills' }));
    expect(refused).toMatchObject({ state: 'refused', refusals: [{ code: 'config_switch_files_left_out', count: 5 }] });
    expect(refused.refusals[0].paths.toSorted()).toEqual(Object.keys(STOPS).sort());
  });

  test('to a folder with a file that does not move: both are named', async () => {
    const ws = await linked({ 'vendor/lib/broken': 'missing', 'docs/lib': '../vendor/lib', 'docs/broken': '../vendor/lib/broken' });
    expect((await dryThenReal(ws)).refusals).toMatchObject([{ code: 'config_switch_files_left_out', paths: expect.arrayContaining(['vendor/lib/broken', 'docs/lib', 'docs/broken']) }]);
  });
});
