/**
 * Integration test (real local DB): the Sessions list's Agent filter under
 * `kortix_v2_ux` (KRTX-5853). Agent chats and sessions are two places: the
 * Agent's chat holds its conversations, and the Sessions list holds sessions.
 * The Sessions list's Agent facet asks for `agent=<slug>` with the label
 * `agent-chat`: the sessions that Agent made for its chats, and no other
 * Agent's. An Agent with none gives an empty list, and no filter gives the
 * plain list back.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accounts, projectSessions, projects } from '@kortix/db';
import { agentChatRuns, agentChats } from '@kortix/db/schema';
import { eq } from 'drizzle-orm';

import { loadProjectSessionInventory, type SessionListFilter } from '../projects/lib/session-list';
import { db } from '../shared/db';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const VIEWER = crypto.randomUUID();
const SCOUT_CHAT = crypto.randomUUID();
const LEDGER_CHAT = crypto.randomUUID();
const tag = crypto.randomUUID().slice(0, 8);
const sid = (id: string) => `${id}-${tag}`;

async function session(id: string, agentName: string, minutesAgo: number) {
  const at = new Date(Date.now() - minutesAgo * 60_000);
  await db.insert(projectSessions).values({
    sessionId: sid(id),
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: sid(id),
    agentName,
    createdBy: VIEWER,
    initiatorType: 'member',
    initiatorId: VIEWER,
    visibility: 'private',
    metadata: { name: id },
    createdAt: at,
    updatedAt: at,
  });
}

/** One thread worker of the viewer's chat with `agentName`: the session the Agent made for a thread. */
async function threadWorker(chatId: string, id: string, agentName: string, minutesAgo: number) {
  await session(id, agentName, minutesAgo);
  await db.insert(agentChatRuns).values({ chatId, sessionId: sid(id), trigger: 'thread', threadRootId: crypto.randomUUID(), requestedByUserId: VIEWER });
}

const list = async (filter: SessionListFilter) =>
  (
    await loadProjectSessionInventory({
      projectId: PROJECT,
      accountId: ACCOUNT,
      userId: VIEWER,
      scope: 'visible',
      boundCredentialSessionId: null,
      canListSessions: true,
      probeManageCapability: async () => false,
      limit: 50,
      filter,
    })
  ).items.map((item) => item.row.sessionId.replace(`-${tag}`, ''));

/** What the Sessions list asks for with one Agent picked in its filter (`project-session-list.tsx`). */
const agentFilter = (agent: string): SessionListFilter => ({ parent: 'root', startedBy: 'me', agent, labels: ['agent-chat'] });

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'session-list-agent-filter-test' });
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: 'p',
    repoUrl: 'https://example.com/p.git',
    metadata: { experimental: { kortix_v2_ux: true } },
  });
  await db.insert(agentChats).values([
    { chatId: SCOUT_CHAT, projectId: PROJECT, agentName: 'scout', userId: VIEWER },
    { chatId: LEDGER_CHAT, projectId: PROJECT, agentName: 'ledger', userId: VIEWER },
  ]);
  await threadWorker(SCOUT_CHAT, 'scout-deck', 'scout', 1);
  await threadWorker(SCOUT_CHAT, 'scout-invoice', 'scout', 2);
  await threadWorker(LEDGER_CHAT, 'ledger-books', 'ledger', 3);
  // Sessions the viewer started on each Agent from the composer: no chat made them.
  await session('scout-plain', 'scout', 4);
  await session('ledger-plain', 'ledger', 5);
});

afterAll(async () => {
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT)); // cascades the chats and their runs
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT)); // cascades sessions
});

describe('the Sessions list filtered by the Agent that made the sessions', () => {
  test('one Agent: only the sessions it made for its chats, newest first', async () => {
    expect(await list(agentFilter('scout'))).toEqual(['scout-deck', 'scout-invoice']);
  });

  test('the other Agent: only its own, none of the first', async () => {
    expect(await list(agentFilter('ledger'))).toEqual(['ledger-books']);
  });

  test('an Agent that made no session: an empty list', async () => {
    expect(await list(agentFilter('quiet'))).toEqual([]);
  });

  test('no Agent picked: the plain list is back, and the Agents\' chat workers stay in their chats', async () => {
    expect(await list({ parent: 'root', startedBy: 'me' })).toEqual(['scout-plain', 'ledger-plain']);
  });
});
