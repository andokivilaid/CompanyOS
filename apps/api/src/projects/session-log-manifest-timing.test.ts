import { expect, mock, test } from 'bun:test';
import { runWithContext } from '../lib/request-context';
import { formatStageEntries, stageSnapshot } from '../lib/server-timing';

let exists = true;
let failedStage: 'manifest_scope' | 'manifest_generation' | 'manifest_messages' | null = null;
const scope = { accountId: 'private-account', projectId: 'private-project', sessionId: 'private-session' };
const message = { message_id: 'private-message', content_hash: 'private-hash', rev: 42, deletedAt: null };

async function result(stage: NonNullable<typeof failedStage>) {
  await Bun.sleep(12);
  if (failedStage === stage) throw new Error('private-error');
  if (stage === 'manifest_scope') return exists ? [{ sessionId: scope.sessionId }] : [];
  if (stage === 'manifest_generation') return [{ generation: 7 }];
  return [message];
}

mock.module('../shared/db', () => ({
  db: {
    select: (columns: Record<string, unknown>) => ({ from: () => ({ where: () => ({
      limit: () => result('sessionId' in columns ? 'manifest_scope' : 'manifest_generation'),
      orderBy: () => result('manifest_messages'),
    }) }) }),
  },
}));
const { readSessionLogManifest } = await import('./session-log-ingest');

async function read() {
  return runWithContext('GET', '/v1/workspaces/private-project/sessions/private-session/log/manifest', async () => {
    const response = readSessionLogManifest(scope);
    if (failedStage) await expect(response).rejects.toThrow('private-error');
    else expect(await response).toEqual(exists ? { generation: 7, messages: [{ message_id: message.message_id, content_hash: message.content_hash, rev: 42, deleted: false }] } : null);
    const stages = stageSnapshot();
    const names = ['manifest_scope', 'manifest_generation', 'manifest_messages'] as const;
    const expected = exists ? names.slice(0, failedStage ? names.indexOf(failedStage) + 1 : 3) : names.slice(0, 1);
    expect(Object.keys(stages)).toEqual(expected);
    for (const name of expected) {
      expect(stages[name]?.count).toBe(1);
      expect(stages[name]?.wallMs).toBeGreaterThanOrEqual(10);
    }
    await Bun.sleep(12);
    expect(stageSnapshot()).toEqual(stages);
    const header = formatStageEntries(stages).join(',');
    expect(header).not.toContain('private');
    expect(header).not.toContain(message.content_hash);
  });
}

test('manifest attributes each read without changing its response or disclosing identity', async () => {
  exists = true;
  failedStage = null;
  await read();
});
test('missing session records scope only and does not read the manifest', async () => {
  exists = false;
  failedStage = null;
  await read();
});
for (const stage of ['manifest_scope', 'manifest_generation', 'manifest_messages'] as const) {
  test(`manifest records ${stage} on rejection without leaking the error`, async () => {
    exists = true;
    failedStage = stage;
    await read();
  });
}
