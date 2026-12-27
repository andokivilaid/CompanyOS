import { afterEach, expect, spyOn, test } from 'bun:test';
import { GitFileRevisionConflictError } from '../git/commit-writer';
import { retryRevisionConflict, revisionRetry } from './revision-retry';

const sleep = spyOn(revisionRetry, 'sleep').mockImplementation(async () => undefined);
afterEach(() => sleep.mockClear());

/** An attempt that conflicts `conflicts` times, then saves. */
function attempts(conflicts: number) {
  let runs = 0;
  return {
    runs: () => runs,
    run: async () => {
      runs += 1;
      if (runs <= conflicts) throw new GitFileRevisionConflictError('kortix.yaml');
      return 'saved';
    },
  };
}

test('a save that lost the race runs again and saves', async () => {
  const a = attempts(2);
  expect(await retryRevisionConflict(a.run)).toBe('saved');
  expect(a.runs()).toBe(3);
  expect(sleep).toHaveBeenCalledTimes(2);
});

test('the fourth conflict is the answer', async () => {
  const a = attempts(9);
  await expect(retryRevisionConflict(a.run)).rejects.toBeInstanceOf(GitFileRevisionConflictError);
  expect(a.runs()).toBe(4);
});

test('any other error is not tried again', async () => {
  let runs = 0;
  await expect(retryRevisionConflict(async () => { runs += 1; throw new Error('no permission'); })).rejects.toThrow('no permission');
  expect(runs).toBe(1);
});
