/**
 * Session search reads each session's stored record once
 * (`searchMatchSql`). It must find what a separate read of every field finds,
 * whatever shape a record has, and skip a value that is not an object.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accounts, projects, projectSessions } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { loadProjectSessionInventory } from './session-list';

const accountId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const userId = crypto.randomUUID();

// Session name: its stored record.
const records: Record<string, unknown> = {
  custom: { custom_name: 'Needle by hand', name: 'x' },
  auto: { name: 'the NEEDLE auto' },
  prompt: { first_prompt: 'find a needle here' },
  source: { source: 'trigger:needle-daily' },
  conversation: { runtime_sessions: [{ title: 'other' }, { title: 'Needle talk' }] },
  // Shapes no code writes today. A row like this must not fail everyone's search;
  // a name that is not text is dropped again by `sessionRowMatchesSearch`.
  number: { name: 12345 },
  nested: { name: { text: 'needle' } },
  empty: { name: null, first_prompt: null, runtime_sessions: 'needle' },
  otherKey: { initial_context: 'needle in the context is not searched' },
  list: [{ name: 'needle' }],
  text: 'needle',
  nothing: null,
  child: { name: 'needle child' },
  plain: {},
};
const ids = new Map(Object.keys(records).map((name) => [name, crypto.randomUUID() as string]));

beforeAll(async () => {
  await db.insert(accounts).values({ accountId, name: 'Session search test' });
  await db.insert(projects).values({ projectId, accountId, name: 'Synthetic', repoUrl: 'https://example.test/search.git' });
  await db.insert(projectSessions).values([...ids].map(([name, sessionId], n) => ({
    sessionId, accountId, projectId, branchName: sessionId, createdBy: userId, updatedAt: new Date(Date.UTC(2026, 10, 1, 0, -n)),
    metadata: sql`${JSON.stringify(records[name])}::text::jsonb`,
    ...(name === 'child' ? { parentSessionId: ids.get('plain')! } : {}),
  })));
  await db.update(projectSessions).set({ metadata: null }).where(eq(projectSessions.sessionId, ids.get('nothing')!));
});
afterAll(async () => {
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
});

async function search(q: string, parent?: 'root') {
  const { items } = await loadProjectSessionInventory({
    accountId, projectId, userId, scope: 'visible', boundCredentialSessionId: null, agentPrincipal: false, canListSessions: false,
    probeManageCapability: async () => false, limit: 50, cursor: null, filter: { q, parent: parent ?? null },
  });
  const names = new Map([...ids].map(([name, id]) => [id, name]));
  return items.map(({ row }) => names.get(row.sessionId));
}

test('finds every searched field, and no other text of the record', async () => {
  expect(await search('needle')).toEqual(['custom', 'auto', 'prompt', 'source', 'conversation', 'child']);
  expect(await search('1234')).toEqual([]);
  expect(await search('needle in the context')).toEqual([]);
  expect(await search('100%')).toEqual([]);
});

test('a root row is found through its child', async () => {
  expect(await search('needle', 'root')).toEqual(['custom', 'auto', 'prompt', 'source', 'conversation', 'plain']);
});

test('a session without a record is still found by its columns', async () => {
  for (const name of ['nothing', 'text', 'list']) expect(await search(ids.get(name)!)).toEqual([name]);
});
