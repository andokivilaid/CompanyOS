import { describe, expect, test } from 'bun:test';

import type { ChangeRequest } from './api/change-requests';
import { landedTitle, waitForChangeRequest } from './merge-feedback';

const echo = (ns: string) => (key: string, values?: Record<string, string | number>) =>
  values?.number != null ? `${ns}.${key}:${values.number}` : `${ns}.${key}`;
const tChange = echo('change');
const tUndo = echo('undo');

describe('landedTitle', () => {
  test('each operation that lands late says its own result, never "Still …"', () => {
    expect(landedTitle('merge', 7, tChange, tUndo)).toBe('change.mergedToast:7');
    expect(landedTitle('merge', null, tChange, tUndo)).toBe('undo.mergedToastUnnumbered');
    expect(landedTitle('undo', 7, tChange, tUndo)).toBe('undo.undoneToast:7');
    expect(landedTitle('undo', undefined, tChange, tUndo)).toBe('undo.undoneToastUnnumbered');
  });
});

describe('waitForChangeRequest', () => {
  const cr = (over: Partial<ChangeRequest>) => ({ change_request: { status: 'open', ...over } as ChangeRequest });
  const noSleep = async () => undefined;

  test('reads until the write lands', async () => {
    const answers = [cr({}), cr({}), cr({ revert: { commit_sha: 'c'.repeat(40), reverted_by: 'u', reverted_at: '2026-12-01T10:00:00Z' } })];
    let reads = 0;
    const done = await waitForChangeRequest(
      async () => answers[reads++]!,
      (c) => Boolean(c.revert),
      { sleep: noSleep },
    );
    expect(done).toBe(true);
    expect(reads).toBe(3);
  });

  test('a failed read is retried, and the reads stop after the limit', async () => {
    let reads = 0;
    const done = await waitForChangeRequest(
      async () => {
        reads += 1;
        if (reads === 1) throw new Error('network');
        return cr({});
      },
      (c) => c.status === 'merged',
      { attempts: 4, sleep: noSleep },
    );
    expect(done).toBe(false);
    expect(reads).toBe(4);
  });
});
