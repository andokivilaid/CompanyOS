import { describe, expect, test } from 'bun:test';
import { type AccessInput, accessChanges, cover, planAccess, type TreeLevel, type TreeRow } from './access';

const HELD = ['/Config/kortix.yaml', '/Config/agents/writer.yaml', '/Config/skills/triage/SKILL.md', '/Config/scripts/tool.ts'];
const MOVED: Array<[string, string[]]> = [
  ['/Config/apps/shop/a.ts', ['/Project/Apps/shop/a.ts']],
  ['/Config/apps/desk/a.ts', ['/Project/Apps/desk/a.ts']],
  ['/Config/docs/guide.md', ['/Project/docs/guide.md']],
  ['/Config/scripts/other.ts', ['/Project/scripts/other.ts']],
];
const row = (audience: string, path: string, level: TreeLevel): TreeRow => ({ audience, path, level });

function input(over: Partial<AccessInput>): AccessInput {
  return {
    root: '/Config',
    rows: [],
    moved: MOVED.map(([tree, from]) => ({ tree, from })),
    held: HELD,
    fixed: ['/Config/agents', '/Config/skills'],
    base: new Map(),
    shares: [],
    treeOf: (path) => path.replace('/Project/Apps', '/Config/apps').replace('/Project', '/Config'),
    ...over,
  };
}
const planned = (over: Partial<AccessInput>) => {
  const i = input(over);
  const plan = planAccess(i);
  return { rows: (who: string) => Object.fromEntries([...(plan.after.get(who) ?? [])].sort()), changes: accessChanges(i, plan), plan };
};

describe('cover', () => {
  test('the highest clean folder, never one that holds an avoided path', () => {
    expect(cover('/C', ['/C/a/1', '/C/a/2', '/C/b/1'], ['/C/b/2'])).toEqual(['/C/a', '/C/b/1']);
    expect(cover('/C', ['/C/a/1'], [])).toEqual(['/C']);
    expect(cover('/C', ['/C/a/1'], [], true)).toEqual(['/C/a']);
    expect(cover('/C/a', ['/C/b'], [])).toEqual([]);
  });
});

describe('the access of moved files', () => {
  test('an agent that edits /Config and read /Project does not edit the files that move', () => {
    const { rows, changes } = planned({ rows: [row('agent', '/Config', 'write')], base: new Map([['agent', 'read']]) });
    expect(changes).toEqual([]);
    expect(rows('agent')).toEqual({ '/Config': 'read', '/Config/agents': 'write', '/Config/kortix.yaml': 'write', '/Config/scripts/tool.ts': 'write', '/Config/skills': 'write' });
  });

  test('somebody with a config folder and nothing in /Project keeps the folder and gains nothing', () => {
    const { rows, changes } = planned({ rows: [row('ana', '/Config', 'manage')] });
    expect(changes).toEqual([]);
    expect(rows('ana')).toEqual({ '/Config/agents': 'manage', '/Config/kortix.yaml': 'manage', '/Config/scripts/tool.ts': 'manage', '/Config/skills': 'manage' });
  });

  test('the names of the files stay hidden from who could not list /Project', () => {
    const { rows, changes } = planned({ rows: [row('workspace', '/Config', 'list')] });
    expect(changes).toEqual([]);
    expect(rows('workspace')).not.toHaveProperty('/Config');
  });

  test('project rights become rows on the folders that moved, and never one on the root', () => {
    const { rows, changes } = planned({ base: new Map([['role', 'write']]) });
    expect(changes).toEqual([]);
    expect(rows('role')).toEqual({ '/Config/apps': 'write', '/Config/docs': 'write', '/Config/scripts/other.ts': 'write' });
  });

  test('a shared folder keeps its people at its new path and at the same level', () => {
    const { rows, changes } = planned({ shares: [row('ana', '/Project/Apps/shop', 'write'), row('ben', '/Project/Apps', 'read'), row('ben', '/Project/Apps/desk', 'manage')] });
    expect(changes).toEqual([]);
    expect(rows('ana')).toEqual({ '/Config/apps/shop': 'write' });
    expect(rows('ben')).toEqual({ '/Config/apps': 'read', '/Config/apps/desk': 'manage' });
  });

  test('a share of all of /Project opens nothing that was config', () => {
    const { rows, changes } = planned({ shares: [row('ana', '/Project', 'manage')] });
    expect(changes).toEqual([]);
    expect(rows('ana')).toEqual({ '/Config/apps': 'manage', '/Config/docs': 'manage', '/Config/scripts/other.ts': 'manage' });
  });

  test('a share of Apps never reaches a file that came from apps', () => {
    const { rows, changes } = planned({
      moved: [...MOVED.map(([tree, from]) => ({ tree, from })), { tree: '/Config/apps/shop/private.ts', from: ['/Project/apps/shop/private.ts'] }],
      shares: [row('ana', '/Project/Apps/shop', 'read')],
    });
    expect(changes).toEqual([]);
    expect(rows('ana')).toEqual({ '/Config/apps/shop/a.ts': 'read' });
  });

  test('two files that become one: the lower of the two levels', () => {
    const { rows } = planned({
      moved: [{ tree: '/Config/apps/shop/a.ts', from: ['/Project/Apps/shop/a.ts', '/Project/apps/shop/a.ts'] }],
      shares: [row('ana', '/Project/Apps', 'read')],
    });
    expect(rows('ana')).toEqual({});
  });

  test('rows that already hold what the files had stay as they are', () => {
    const { plan, changes } = planned({ rows: [row('role', '/Config', 'read')], base: new Map([['role', 'read']]) });
    expect(changes).toEqual([]);
    expect(plan.after.size).toBe(0);
  });

  test('a share on a folder with no file is named: the volume has no empty folder', () => {
    const { plan } = planned({ shares: [row('ana', '/Project/Empty', 'read')] });
    expect(plan.empty).toEqual([row('ana', '/Project/Empty', 'read')]);
  });

  test('a file whose level cannot be told from a config file is reported, not widened', () => {
    const { changes } = planned({
      rows: [row('ana', '/Config/agents/writer.yaml', 'manage')],
      moved: [{ tree: '/Config/agents/writer.yaml', from: ['/Project/agents/writer/notes.md'] }],
    });
    expect(changes).toContainEqual({ audience: 'ana', path: '/Config/agents/writer.yaml', before: 'manage', after: null });
  });
});
