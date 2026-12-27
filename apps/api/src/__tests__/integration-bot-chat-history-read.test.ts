/**
 * Integration test (real local DB): a Bot chat's session reads the chat's
 * earlier sessions (Bots v1, flag `kortix_v2_ux`).
 *
 * A chat rotates onto a new session and tells it to read the sessions it
 * replaced (`kortix sessions log <id>`, agent-bots/chat-note.ts). Those
 * sessions are private, the box token is an agent principal, and a scoped
 * agent grant without `project.session.start` gets no `peerRead`. The rule
 * that opens them: both sessions are `chat` runs of one `agent_chats` row and
 * the target is older. A read only, on read routes only (`spawnAncestorRead`),
 * and never with the flag off.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accounts, agentChatRuns, agentChats, projectSessions, projects } from '@kortix/db';
import { eq } from 'drizzle-orm';

import type { Actor } from '../iam/actor';
import { loadVisibleSession } from '../projects/lib/session-visibility';
import type { ProjectRow } from '../projects/lib/serializers';
import { db } from '../shared/db';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const PERSON = crypto.randomUUID();
const CHAT = crypto.randomUUID();
const OTHER_CHAT = crypto.randomUUID();
const tag = crypto.randomUUID().slice(0, 8);
const id = (name: string) => `${name}-${tag}`;

let projectRow: ProjectRow;

/** The box token of `session`: an agent principal whose scoped grant lacks `project.session.start`. */
function boxActor(session: string): Actor {
  return {
    userId: PERSON,
    accountId: ACCOUNT,
    credential: {
      kind: 'agent_session',
      tokenId: crypto.randomUUID(),
      projectId: PROJECT,
      sessionId: id(session),
      agentGrant: { permissions: ['project.session.read'] },
      serviceAccountId: crypto.randomUUID(),
      activated: true,
      agentPrincipal: true,
      onBehalfOfUserId: PERSON,
    },
    ctx: {},
  } as unknown as Actor;
}

const readAs = (caller: string, target: string, opts: { readRoute?: boolean; flagOn?: boolean } = {}) =>
  loadVisibleSession(
    { row: opts.flagOn === false ? { ...projectRow, metadata: {} } : projectRow, userId: PERSON, actor: boxActor(caller) },
    id(target),
    id(caller),
    id(caller),
    { spawnAncestorRead: opts.readRoute ?? true, peerRead: true },
  );

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'bot-chat-history-read-test' });
  [projectRow] = (await db
    .insert(projects)
    .values({ projectId: PROJECT, accountId: ACCOUNT, name: 'p', repoUrl: 'https://example.com/p.git', metadata: { experimental: { kortix_v2_ux: true } } })
    .returning()) as ProjectRow[];
  for (const name of ['gen1', 'gen2', 'gen3', 'child', 'other']) {
    await db.insert(projectSessions).values({
      sessionId: id(name),
      accountId: ACCOUNT,
      projectId: PROJECT,
      branchName: id(name),
      createdBy: PERSON,
      visibility: 'private',
      metadata: {},
    });
  }
  await db.insert(agentChats).values([
    { chatId: CHAT, projectId: PROJECT, agentName: 'ledger', userId: PERSON, currentSessionId: id('gen2'), generation: 2 },
    { chatId: OTHER_CHAT, projectId: PROJECT, agentName: 'helper', userId: PERSON, currentSessionId: id('other'), generation: 1 },
  ]);
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
  await db.insert(agentChatRuns).values([
    { chatId: CHAT, sessionId: id('gen1'), trigger: 'chat', createdAt: at(1) },
    { chatId: CHAT, sessionId: id('child'), trigger: 'child', parentSessionId: id('gen1'), createdAt: at(2) },
    { chatId: CHAT, sessionId: id('gen2'), trigger: 'chat', createdAt: at(3) },
    { chatId: CHAT, sessionId: id('gen3'), trigger: 'chat', createdAt: at(4) },
    { chatId: OTHER_CHAT, sessionId: id('other'), trigger: 'chat', createdAt: at(0) },
  ]);
});

afterAll(async () => {
  await db.delete(agentChats).where(eq(agentChats.projectId, PROJECT)); // cascades runs
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT)); // cascades sessions
});

describe('a Bot chat session reads the chat sessions before it', () => {
  test('the current session reads an earlier generation, as a reader, never an owner', async () => {
    const access = await readAs('gen2', 'gen1');
    expect(access?.row.sessionId).toBe(id('gen1'));
    expect(access?.isOwner).toBe(false);
    expect(access?.canManageLifecycle).toBe(false);
  });

  test('a route that may change the session never opens it', async () => {
    expect(await readAs('gen2', 'gen1', { readRoute: false })).toBeNull();
  });

  test('flag off: no read', async () => {
    expect(await readAs('gen2', 'gen1', { flagOn: false })).toBeNull();
  });

  test('a later generation, a child run and another chat stay hidden', async () => {
    expect(await readAs('gen2', 'gen3')).toBeNull();
    expect(await readAs('gen2', 'child')).toBeNull();
    expect(await readAs('gen2', 'other')).toBeNull();
  });

  test('a child run does not read the chat through this rule', async () => {
    expect(await readAs('child', 'gen1')).toBeNull();
  });
});
