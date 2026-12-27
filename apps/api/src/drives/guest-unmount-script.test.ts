/**
 * The guest sweep of a box that resumed from memory (`guestUnmountScript`,
 * drives/volumes.ts): run by bash against a mount table file, with `umount`
 * replaced by a function that writes down what it is asked to unmount.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guestUnmountScript } from './volumes';

const dir = mkdtempSync(join(tmpdir(), 'guest-unmount-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** One `/proc/self/mountinfo` line whose mount point (field 5) is `escaped`, as the kernel writes it. */
const line = (n: number, escaped: string) => `${n} 1 0:${n} / ${escaped} rw,relatime shared:${n} - virtiofs drive rw`;

const TABLE = [
  line(20, '/'),
  line(21, '/drives'),
  line(22, '/drives/project'),
  line(23, '/drives/me'),
  line(24, '/drives/me/Memory'),
  line(25, '/drives/Q3\\040plans'),
  line(26, '/drivesX'),
  line(27, '/workspace'),
].join('\n');

/** Runs the script on `TABLE`: the paths `umount` was asked for, in order, and the exit code. `busy`: a path whose unmount fails. */
function sweep(keep: string[], busy?: string): { unmounted: string[]; code: number } {
  const table = join(dir, `mountinfo-${crypto.randomUUID()}`);
  const out = join(dir, `out-${crypto.randomUUID()}`);
  writeFileSync(table, `${TABLE}\n`);
  writeFileSync(out, '');
  const fake = `umount() { [ "$1" = -l ] && shift; printf '%s\\n' "$1" >> ${JSON.stringify(out)}; [ "$1" != ${JSON.stringify(busy ?? '')} ]; }; `;
  const run = Bun.spawnSync(['bash', '-c', fake + guestUnmountScript('/drives', keep, table)]);
  const unmounted = readFileSync(out, 'utf8').split('\n').filter(Boolean);
  return { unmounted, code: run.exitCode };
}

describe('guestUnmountScript', () => {
  test('unmounts every mount point under the root that is not kept, deepest first, and decodes an escaped space', () => {
    const { unmounted, code } = sweep(['/drives/project']);
    expect(code).toBe(0);
    // `/drives` itself, `/drivesX` and `/workspace` are not under `/drives/`; the kept folder stays.
    expect([...new Set(unmounted)]).toEqual(['/drives/me/Memory', '/drives/me', '/drives/Q3 plans']);
  });

  test('a kept path with a space stays mounted', () => {
    const { unmounted, code } = sweep(['/drives/Q3 plans', '/drives/me', '/drives/me/Memory', '/drives/project']);
    expect(code).toBe(0);
    expect(unmounted).toEqual([]);
  });

  test('an unmount that fails, also lazily, makes the script exit 1 after it tried the others', () => {
    const { unmounted, code } = sweep([], '/drives/me');
    expect(code).toBe(1);
    expect([...new Set(unmounted)]).toEqual(['/drives/project', '/drives/me/Memory', '/drives/me', '/drives/Q3 plans']);
  });
});
