import { describe, expect, test } from 'bun:test';
import { mountsUnderIn, parseMountPoints } from '../lib/mounts';

// /proc/self/mountinfo lines: field 5 is the mount point, octal-escaped.
const mountinfo = [
  '24 1 252:16 / /work rw,noatime - xfs /dev/vdb rw',
  '310 24 7:1 /p/a_node_modules /work/wt-a/node_modules rw,noatime - xfs /dev/loop1 rw',
  '311 24 7:1 /p/a_next /work/wt-a/apps/web/.next rw,noatime - xfs /dev/loop1 rw',
  '312 24 7:1 /p/ab_next /work/wt-ab/apps/web/.next rw,noatime - xfs /dev/loop1 rw',
  '313 24 7:1 /p/space /work/wt-a/dir\\040with\\040space rw - xfs /dev/loop1 rw',
  '',
].join('\n');

describe('mount points under a checkout', () => {
  test('mountinfo paths are unescaped', () => {
    expect(parseMountPoints(mountinfo)).toContain('/work/wt-a/dir with space');
  });

  test('only mounts inside the directory, deepest first; a sibling with the same prefix is not inside', () => {
    const mounts = mountsUnderIn(mountinfo, '/work/wt-a/');
    expect(mounts[0]).toBe('/work/wt-a/apps/web/.next');
    expect([...mounts].sort()).toEqual(['/work/wt-a/apps/web/.next', '/work/wt-a/dir with space', '/work/wt-a/node_modules']);
  });

  test('the directory itself counts when it is the mount point', () => {
    expect(mountsUnderIn(mountinfo, '/work/wt-ab/apps/web/.next')).toEqual(['/work/wt-ab/apps/web/.next']);
  });

  test('no /proc (macOS): nothing is mounted', () => {
    expect(mountsUnderIn('', '/work/wt-a')).toEqual([]);
  });
});
