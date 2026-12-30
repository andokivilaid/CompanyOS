import { afterEach, expect, jest, mock, test } from 'bun:test';

let resolveTips: () => Promise<{ baseSha: string; headSha: string }> = async () => ({ baseSha: 'new-base', headSha: 'new-head' });
const writes: unknown[] = [];
mock.module('./git', () => ({ resolveLiveBranchTips: () => resolveTips() }));
mock.module('../shared/db', () => ({ db: { update: () => ({ set: (value: unknown) => ({ where: async () => { writes.push(value); } }) }) } }));
const { refreshCrTips } = await import('./change-request-tip-refresh');

const cr = { crId: 'test-cr', status: 'open', baseRef: 'dev', headRef: 'session-test', baseCommitSha: 'old-base', headCommitSha: 'old-head' };
const project = async () => ({ projectId: 'test-project', repoUrl: 'https://git.example.test/repo.git', defaultBranch: 'dev', manifestPath: 'kortix.yaml' });
async function settle() { for (let i = 0; i < 20; i++) await Promise.resolve(); }
afterEach(() => { jest.useRealTimers(); writes.length = 0; });

test('a stalled tip refresh returns cached metadata before the request deadline and never writes late tips', async () => {
  jest.useFakeTimers();
  let finish: (tips: { baseSha: string; headSha: string }) => void = () => {};
  resolveTips = () => new Promise((resolve) => { finish = resolve; });
  let returned = false;
  const refresh = refreshCrTips({ cr, project }).then(() => { returned = true; });
  await settle();
  jest.advanceTimersByTime(3_000);
  await settle();
  expect(returned).toBe(true);
  await refresh;
  finish({ baseSha: 'late-base', headSha: 'late-head' });
  await settle();
  expect(writes).toEqual([]);
});

test('a fast refresh persists live tips', async () => {
  resolveTips = async () => ({ baseSha: 'new-base', headSha: 'new-head' });
  await refreshCrTips({ cr, project });
  expect(writes).toEqual([{ baseCommitSha: 'new-base', headCommitSha: 'new-head', updatedAt: expect.any(Date) }]);
});

test('unchanged and closed requests do not write', async () => {
  resolveTips = async () => ({ baseSha: 'old-base', headSha: 'old-head' });
  await refreshCrTips({ cr, project });
  await refreshCrTips({ cr: { ...cr, status: 'closed' }, project: async () => { throw new Error('must not load credentials'); } });
  expect(writes).toEqual([]);
});

test('credential failure and missing branches preserve cached metadata', async () => {
  await refreshCrTips({ cr, project: async () => { throw new Error('credentials unavailable'); } });
  resolveTips = async () => { throw new Error('branch missing'); };
  await refreshCrTips({ cr, project });
  expect(writes).toEqual([]);
});
