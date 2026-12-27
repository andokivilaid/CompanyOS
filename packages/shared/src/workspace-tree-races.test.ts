/**
 * What another process does between two steps of a sync. Each test runs that
 * process in a hook on one `rename` or `unlink`, so the order is fixed.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Step = (from: string, to: string) => void;
let before: Step | null = null;
let after: Step | null = null;
let onUnlink: ((path: string) => void) | null = null;
const real = { ...fs };
mock.module('node:fs/promises', () => ({
  ...real,
  rename: async (from: string, to: string) => {
    before?.(from, to);
    await real.rename(from, to);
    after?.(from, to);
  },
  unlink: async (path: string) => {
    onUnlink?.(path);
    await real.unlink(path);
  },
}));
const { dropForeignSessionTree, readSessionTreeEdits, readSessionTreeState, withSessionTreeLock, writeSessionTreeState, writeTreeFile } = await import('./workspace-tree-fs');

let dir: string;
let lock: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tree-races-'));
  lock = join(dir, '.kortix/tree/lock');
  mkdirSync(join(dir, '.kortix/tree'), { recursive: true });
});
afterEach(() => {
  before = after = onUnlink = null;
  rmSync(dir, { recursive: true, force: true });
});
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const at = { format: 1 as const, workspace_id: 'w1', session_id: 's1', version: `vc_${'0'.repeat(26)}`, view: 'a'.repeat(64), behind: {} };

test('an edit right after a file is put in place is an edit, never recorded as the workspace\'s file', async () => {
  after = (_from, to) => {
    if (to.endsWith('/a.txt')) writeFileSync(to, 'the agent wrote this');
  };
  const entry = await writeTreeFile(dir, ['a.txt', '100644', sha('workspace'), 9], Buffer.from('workspace'));
  after = null;
  await writeSessionTreeState(dir, { ...at, files: { 'a.txt': entry! } });
  expect(await readSessionTreeEdits(dir, (await readSessionTreeState(dir))!)).toEqual({ added: [], changed: ['a.txt'], removed: [] });
});

test('two waiting processes see one stale lock: the later one leaves the lock the first one made', async () => {
  writeFileSync(lock, '999999999 another-boot');
  // A process that lives, on this boot: as its lock would read.
  const mine = await withSessionTreeLock(join(dir, 'other'), 0, async () => readFileSync(join(dir, 'other/.kortix/tree/lock'), 'utf8'));
  const theirs = mine!.value.replace(/^\d+/, String(process.ppid));
  before = (from) => {
    if (from !== lock) return;
    before = null;
    unlinkSync(lock);
    writeFileSync(lock, theirs);
  };
  let ran = false;
  expect(await withSessionTreeLock(dir, 0, async () => (ran = true))).toBeNull();
  expect([ran, readFileSync(lock, 'utf8')]).toEqual([false, theirs]);
});

test('the same for an old lock with no text: a new one not yet written is not it', async () => {
  writeFileSync(lock, '');
  utimesSync(lock, 1, 1);
  before = (from) => {
    if (from !== lock) return;
    before = null;
    unlinkSync(lock);
    writeFileSync(lock, '');
  };
  expect(await withSessionTreeLock(dir, 0, async () => 1)).toBeNull();
  expect([existsSync(lock), Date.now() - statSync(lock).mtimeMs < 10_000]).toEqual([true, true]);
});

test("a boot that dies while it takes another session's files away: the next one reads none of them as deleted here", async () => {
  for (const path of ['a', 'b', 'mine']) writeFileSync(join(dir, path), path === 'mine' ? 'edited' : path);
  await writeSessionTreeState(dir, { ...at, session_id: 'other', files: Object.fromEntries(['a', 'b', 'mine', 'gone'].map((path) => [path, [sha(path), 1, -1]])) });
  let left = 1;
  onUnlink = () => {
    if (left-- === 0) throw new Error('the box stopped');
  };
  const target = { dir, workspaceId: 'w1', sessionId: 's1' };
  await expect(dropForeignSessionTree(target)).rejects.toThrow('the box stopped');
  // Here the box did not stop: let the removal that was under way end before the next boot.
  while (existsSync(join(dir, 'a')) && existsSync(join(dir, 'b'))) await Bun.sleep(1);
  onUnlink = null;
  expect(await dropForeignSessionTree(target)).toBe(true);
  const state = (await readSessionTreeState(dir))!;
  expect([existsSync(join(dir, 'a')), existsSync(join(dir, 'b')), Object.keys(state.files).sort()]).toEqual([false, false, ['gone', 'mine']]);
});
