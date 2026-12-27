import { expect, test } from 'bun:test';
import { oneTreeDrivePath } from './one-tree-path';

test.each([
  ['/Project', '/Config'],
  ['/Project/docs/plan.md', '/Config/docs/plan.md'],
  ['/Project/Apps/site/index.html', '/Config/apps/site/index.html'],
  ['/Project/Memory', '/Memory'],
  ['/Project/Memory/facts.md', '/Memory/facts.md'],
  ['/Projects/a.md', '/Projects/a.md'],
  ['/Users/ana/Project', '/Users/ana/Project'],
  ['/', '/'],
])('%s is at %s with one tree', (before, after) => {
  expect(oneTreeDrivePath(before)).toBe(after);
});
