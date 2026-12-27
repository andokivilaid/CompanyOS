import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accountMembers, accounts, projectMembers, projectSessions, projects, sessionLifecycleCommands, sessionSandboxes } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { app } from '../index';
import { createAccountToken } from '../repositories/account-tokens';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { upsertResourceGrant } from '../iam/resource-grants';
import { insertIntoView } from './helpers/compat-views';

const accountId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const userId = crypto.randomUUID();
const sessionId = crypto.randomUUID();
let human = '';
let agent = '';

beforeAll(async () => {
  await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${`${userId}@example.test`})`);
  await db.insert(accounts).values({ accountId, name: 'synthetic prompt edit' });
  await db.insert(projects).values({ projectId, accountId, name: 'synthetic', repoUrl: 'file:///nonexistent/prompt-edit.git' });
  await insertIntoView(db, accountMembers, { userId, accountId, accountRole: 'member' });
  await insertIntoView(db, projectMembers, { userId, accountId, projectId, projectRole: 'member' });
  await db.insert(projectSessions).values({ sessionId, accountId, projectId, branchName: sessionId, createdBy: userId, agentName: 'worker', visibility: 'project', status: 'stopped' });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId, projectId, status: 'active', config: {}, metadata: {} });
  human = (await createAccountToken({ accountId, projectId, userId, name: 'synthetic person' })).secretKey;
  const serviceAccountId = await ensureAgentServiceAccount({ accountId, projectId, agentName: 'worker' });
  agent = (await createAccountToken({ accountId, projectId, userId, sessionId, serviceAccountId, onBehalfOfUserId: userId,
    name: 'synthetic agent', agentGrant: { agent: 'worker', permissions: 'all', connectors: [] } })).secretKey;
});
afterAll(async () => {
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
  await db.execute(sql`delete from auth.users where id = ${userId}::uuid`);
});

const request = (method: string, path: string, token: string, body: object) => app.request(
  `/v1/workspaces/${projectId}/sessions/${sessionId}/prompts${path}`,
  { method, headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) },
);
const stored = (id: string) => db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.commandId, id));
async function waiting(target: string) {
  const commandId = crypto.randomUUID();
  await db.insert(sessionLifecycleCommands).values({ commandId, commandType: 'continue_session', source: 'ui', accountId, projectId, sessionId,
    actorUserId: userId, payload: { clientMessageId: crypto.randomUUID(), text: 'Original synthetic prompt', bindTurnIdentity: true,
      overrides: { agent: target, model: { providerID: 'kortix', modelID: 'synthetic' } } }, result: { held: true } });
  return commandId;
}
const grant = (resourceId: string) => upsertResourceGrant({ accountId, projectId, resourceType: 'agent', resourceId,
  principalType: 'member', principalId: userId, grantedBy: userId });

test('editing a waiting prompt checks its override agent just like sending it, without mutating a refused row', async () => {
  await grant('worker');
  const id = await waiting('reviewer');
  const before = await stored(id);
  const sent = await request('POST', '', agent, { client_message_id: crypto.randomUUID(), parts: [{ type: 'text', text: 'Synthetic new prompt' }], overrides: { agent: 'reviewer' } });
  expect({ status: sent.status, body: await sent.clone().json() }).toMatchObject({ status: 403 });
  expect(await sent.json()).toMatchObject({ code: 'agent_not_accessible' });
  const edited = await request('PATCH', `/${id}`, agent, { text: 'Changed synthetic prompt' });
  expect(edited.status).toBe(403);
  expect(await edited.json()).toMatchObject({ code: 'agent_not_accessible' });
  expect(await stored(id)).toEqual(before);
  const interrupted = await request('PATCH', `/${id}`, agent, { delivery: 'interrupt' });
  expect(interrupted.status).toBe(403);
  expect(await stored(id)).toEqual(before);

  await grant('reviewer');
  const allowed = await request('PATCH', `/${id}`, agent, { text: 'Changed synthetic prompt' });
  expect(allowed.status).toBe(200);
  expect((await stored(id))[0]?.payload.text).toBe('Changed synthetic prompt');
  expect((await stored(id))[0]?.result.held).toBe(true);
  const own = await request('PATCH', `/${id}`, human, { text: 'Author edit' });
  expect(own.status).toBe(200);
  expect((await stored(id))[0]?.payload.text).toBe('Author edit');
});
