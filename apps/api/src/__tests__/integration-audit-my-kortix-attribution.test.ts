/**
 * Integration test (real local DB): a My Kortix request's audit row names the
 * agent, its session and the person it acts for.
 *
 * A My Kortix token names no service account, so the API classifies it as a
 * `pat`. It is still an agent session: its row must carry the same agent
 * fields an agent_session row carries, with the person as the actor.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { agentAttributionForSnapshot } from '../shared/audit';
import type { HonoIdentitySnapshot } from '../shared/audit-scope';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const PERSON = crypto.randomUUID();
const SESSION = `audit-mykortix-${crypto.randomUUID()}`;

async function raw(text: string): Promise<void> {
  await db.execute(sql.raw(text));
}

function snapshot(overrides: Partial<HonoIdentitySnapshot>): HonoIdentitySnapshot {
  return {
    tokenUserId: PERSON,
    accountId: ACCOUNT,
    authType: 'pat',
    apiKeyType: undefined,
    sessionIdVar: SESSION,
    hasAgentGrant: true,
    actor: { userId: PERSON, accountId: ACCOUNT, credential: { kind: 'pat', tokenId: crypto.randomUUID(), projectId: PROJECT }, ctx: {} },
    credential: {},
    onBehalfOfUserIdVar: PERSON,
    path: `/v1/projects/${PROJECT}/sessions`,
    ...overrides,
  };
}

beforeAll(async () => {
  await raw(`insert into kortix.accounts (account_id, name) values ('${ACCOUNT}','audit-mykortix')`);
  await raw(
    `insert into kortix.projects (project_id, account_id, name, repo_url)
     values ('${PROJECT}','${ACCOUNT}','p','https://example.invalid/p.git')`,
  );
  await raw(
    `insert into kortix.project_sessions (session_id, account_id, project_id, branch_name, agent_name, created_by)
     values ('${SESSION}','${ACCOUNT}','${PROJECT}','kortix/${SESSION}','mykortix','${PERSON}')`,
  );
});

afterAll(async () => {
  await raw(`delete from kortix.accounts where account_id = '${ACCOUNT}'`);
});

describe('audit attribution of a session token with no service account (My Kortix)', () => {
  test('the row names My Kortix, the person it acts for, and the person as actor', async () => {
    expect(await agentAttributionForSnapshot(snapshot({}))).toEqual({
      actorUserId: PERSON,
      agentId: null,
      agentName: 'mykortix',
      onBehalfOfUserId: PERSON,
      initiatorActorType: 'human',
      initiatorActorId: PERSON,
    });
  });

  test("a person's own PAT with no session is not an agent", async () => {
    expect(await agentAttributionForSnapshot(snapshot({ sessionIdVar: null }))).toBeNull();
  });
});
