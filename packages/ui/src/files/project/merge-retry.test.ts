import { expect, test } from 'bun:test';
import { retryWhileGitIsBusy } from './merge-retry';

const busy = (code = 'git_mirror_unavailable') => Object.assign(new Error('synthetic'), { status: 503, code });

test('a merge the server is too busy to answer is asked again, and lands', async () => {
  let asked = 0;
  const waits: number[] = [];
  const answer = await retryWhileGitIsBusy(
    async () => {
      asked += 1;
      if (asked === 1) throw busy();
      if (asked === 2) throw busy('CR_GOVERNANCE_UNVERIFIED');
      return 'merged';
    },
    async (ms) => void waits.push(ms),
  );
  expect(answer).toBe('merged');
  expect(waits).toEqual([2_000, 5_000]);
});

test('it gives up after two more tries and keeps the refusal', async () => {
  let asked = 0;
  const failure = await retryWhileGitIsBusy(async () => { asked += 1; throw busy(); }, async () => undefined).catch((e: unknown) => e);
  expect(asked).toBe(3);
  expect(failure).toMatchObject({ code: 'git_mirror_unavailable' });
});

test('any other refusal is never asked twice', async () => {
  let asked = 0;
  const conflict = Object.assign(new Error('conflict'), { status: 409, code: 'MERGE_CONFLICT' });
  await expect(retryWhileGitIsBusy(async () => { asked += 1; throw conflict; }, async () => undefined)).rejects.toBe(conflict);
  expect(asked).toBe(1);
});
