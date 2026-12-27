import { beforeEach, expect, mock, test } from 'bun:test';
import type { VolumeEntry } from '../volumes';
import { resetLogWindowsForTests } from '../../shared/log-window';

let pages: { entries: VolumeEntry[]; next_cursor?: string }[] = [];
const calls: unknown[] = [];
const diagnostics: unknown[] = [];
mock.module('../volumes', () => ({
  isKortixInternalPath: (path: string) => path.startsWith('/.kortix/'),
  listVolumeFilesPage: async (...args: unknown[]) => { calls.push(args); return pages.shift(); },
}));
mock.module('../../lib/logger', () => ({ logger: { info: (...args: unknown[]) => diagnostics.push(args) } }));
const { listAtHead, MAX_INDEX_ENTRIES } = await import('./listing');
const volume = { name: 'synthetic-volume', region: null };
const entry = (i: number): VolumeEntry => ({ path: `/file-${i}`, type: 'file', size: 0, mtime: 0 });
const full = () => Array.from({ length: MAX_INDEX_ENTRIES }, (_, i) => entry(i));
beforeEach(() => { pages = []; calls.length = 0; diagnostics.length = 0; resetLogWindowsForTests(); });

test('exact ceiling is complete, including excluded entries on a later page', async () => {
  pages = [{ entries: full(), next_cursor: 'next' }, { entries: [
    { ...entry(1), path: '/.keep' }, { ...entry(2), type: 'symlink' },
    { ...entry(3), path: '/.kortix/internal' }, { ...entry(4), path: 'relative' },
  ] }];
  const result = await listAtHead(volume, 'commit');
  expect(result.entries).toHaveLength(MAX_INDEX_ENTRIES);
  expect(result.truncated).toBe(false);
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual([volume, '/', expect.objectContaining({ at: 'commit', cursor: 'next', recursive: true })]);
  expect(diagnostics).toHaveLength(0);
});

test('overflow keeps the first ceiling entries and bounds diagnostics across live-head listings', async () => {
  for (let i = 0; i < 3; i++) {
    pages = [{ entries: full(), next_cursor: 'next' }, { entries: [entry(MAX_INDEX_ENTRIES)], next_cursor: 'unread' }];
    const result = await listAtHead(volume, null);
    expect(result.truncated).toBe(true);
    expect(result.entries).toHaveLength(MAX_INDEX_ENTRIES);
    expect(result.entries.at(-1)?.path).toBe(`/file-${MAX_INDEX_ENTRIES - 1}`);
    expect(pages).toHaveLength(0);
  }
  expect(calls).toHaveLength(6);
  expect(diagnostics).toHaveLength(1);
});

test('empty listing is complete', async () => {
  pages = [{ entries: [] }];
  expect(await listAtHead(volume, null)).toEqual({ entries: [], truncated: false });
});

test('overflow on a single page stays capped and another volume has its own diagnostic', async () => {
  for (const name of ['synthetic-volume', 'other-volume']) {
    pages = [{ entries: [...full(), entry(MAX_INDEX_ENTRIES)] }];
    expect((await listAtHead({ ...volume, name }, 'commit')).truncated).toBe(true);
  }
  expect(diagnostics).toHaveLength(2);
});
