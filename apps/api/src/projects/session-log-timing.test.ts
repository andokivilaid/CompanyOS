import { expect, mock, test } from 'bun:test';
import { runWithContext } from '../lib/request-context';
import { formatStageEntries, stageSnapshot } from '../lib/server-timing';
import { generateAccountTokenPair } from '../shared/crypto';

let failCommit = false;
mock.module('../shared/db', () => ({
  db: {
    select: () => ({ from: () => ({
      innerJoin: () => ({ where: () => ({ limit: async () => [] }) }),
      where: () => ({ limit: async () => [{ sessionId: 'private-session' }] }),
    }) }),
    transaction: async (run: (tx: unknown) => Promise<unknown>) => {
      const result = await run({ execute: async () => [{ locked: false }] });
      await Bun.sleep(12);
      if (failCommit) throw new Error('private-error');
      return result;
    },
  },
}));
const { validateAccountToken } = await import('../repositories/account-tokens');
const { ingestSessionLogJournal } = await import('./session-log-ingest');
const path = '/v1/workspaces/private-project/sessions/private-session/log/journal';

test('a rejected PAT reports lookup only, without the bearer or identity', async () => {
  const { secretKey } = generateAccountTokenPair();
  await runWithContext('POST', path, async () => {
    expect((await validateAccountToken(secretKey)).isValid).toBe(false);
    expect(formatStageEntries(stageSnapshot())).toEqual([expect.stringMatching(/^token_lookup;dur=\d+;desc="n=1"$/)]);
  });
});

for (const fails of [false, true]) {
  test(`journal measures commit settlement on a busy batch, commit failure: ${fails}`, async () => {
    failCommit = fails;
    await runWithContext('POST', path, async () => {
      const request = ingestSessionLogJournal(
        { accountId: 'private-account', projectId: 'private-project', sessionId: 'private-session' },
        { generation: 7, puts: [], threads: [], tombstones: [{ message_id: 'private-message', rev: 42 }] },
      );
      if (fails) await expect(request).rejects.toThrow('private-error');
      else expect((await request).status).toBe(429);
      const stages = stageSnapshot();
      expect(formatStageEntries(stages)).toEqual([expect.stringMatching(/^journal_commit;dur=\d+;desc="n=1"$/)]);
      expect(stages.journal_commit?.wallMs).toBeGreaterThanOrEqual(10);
    });
  });
}
