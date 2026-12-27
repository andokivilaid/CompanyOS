import { afterAll, expect, mock, test } from 'bun:test';
import { RepositoryDisconnectedError } from '../../shared/repository-health';

let failure: Error = new Error('database unavailable');
const realDb = await import('../../shared/db');
mock.module('../../shared/db', () => ({
  ...realDb,
  db: { select: () => { throw failure; } },
}));
const { resolveProjectGitAccessById } = await import('./git');
afterAll(() => mock.restore());

test('lazy access preserves a typed repository disconnect', async () => {
  failure = new RepositoryDisconnectedError({ reason: 'app_uninstalled', repository: 'synthetic/repository', installationId: null });
  await expect(resolveProjectGitAccessById('synthetic-project')).rejects.toBe(failure);
});

test('lazy access retains the generic failure fallback', async () => {
  failure = new Error('database unavailable');
  expect(await resolveProjectGitAccessById('synthetic-project')).toBeNull();
});
