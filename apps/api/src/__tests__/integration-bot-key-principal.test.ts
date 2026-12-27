/**
 * A bot's workspace key holds exactly the roles bound to the bot. It names no
 * session, so it is never an unattended agent run (`tokenNamesItsAgent`),
 * whose default ceiling holds every grantable action: a bot whose last role
 * is removed or expires can do nothing.
 *
 * Real Postgres, the real key route and the real HTTP app. Synthetic data only.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { LISTS, agentFile, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { db } = await import('../shared/db');

const world = pathAccessSeedWorld('kortix-bot-key-principal-');
beforeAll(() => world.setup('integration-bot-key-principal'));
afterAll(() => world.teardown());

const FILES = {
  'kortix.yaml': 'default_agent: writer\nimports:\n  - agents/\n',
  'agents/writer.yaml': agentFile('writer', LISTS.writer!),
  'workflows/x.md': 'X1\n',
};

/** A bot's key, made by the owner through the key route. It binds the `member` role to the bot. */
async function botKey(w: Workspace) {
  const made = await call(w, 'POST', `/v1/workspaces/${w.projectId}/keys`, { acts_as: 'bot', bot: 'synthetic-bot', name: 'synthetic-bot-key' });
  expect(made.status).toBe(201);
  const [row] = await db.execute<{ id: string }>(sql`
    select user_id::text as id from kortix.account_tokens where account_id = ${w.accountId} and name = 'synthetic-bot-key'`);
  return { as: { ...w, token: made.body.secret_key as string } as Workspace, botId: row!.id };
}

/** What the key may do: read a file, read the secrets list, invite a person. */
async function reach(w: Workspace, as: Workspace) {
  const base = `/v1/projects/${w.projectId}`;
  return {
    file: (await call(as, 'GET', `${base}/files/content?path=workflows/x.md&ref=main`)).status,
    secrets: (await call(as, 'GET', `${base}/secrets`)).status,
    invite: (await call(as, 'POST', `${base}/access/invite`, { email: 'synthetic-invite@example.test', role: 'member' })).status,
  };
}

const NOTHING = { file: 403, secrets: 403, invite: 403 };

test("a bot's key does what the bot's roles allow", async () => {
  const w = await world.workspaceAt('off', FILES);
  const { as, botId } = await botKey(w);
  // The `member` role alone opens none of the three.
  expect(await reach(w, as)).toEqual(NOTHING);
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    select ${w.accountId}, 'service_account', ${botId}, role_id, 'project', ${w.projectId} from kortix.iam_roles where key = 'manager' and account_id is null`);
  clearAuthorizeCaches();
  expect(await reach(w, as)).toEqual({ file: 200, secrets: 200, invite: 201 });
});

test('a bot whose last role is removed can do nothing', async () => {
  const w = await world.workspaceAt('off', FILES);
  const { as, botId } = await botKey(w);
  await db.execute(sql`delete from kortix.role_assignments where principal_type = 'service_account' and principal_id = ${botId}`);
  clearAuthorizeCaches();
  expect(await reach(w, as)).toEqual(NOTHING);
});

test('a bot whose only role has expired can do nothing', async () => {
  const w = await world.workspaceAt('off', FILES);
  const { as, botId } = await botKey(w);
  await db.execute(sql`update kortix.role_assignments set expires_at = now() - interval '1 minute' where principal_type = 'service_account' and principal_id = ${botId}`);
  clearAuthorizeCaches();
  expect(await reach(w, as)).toEqual(NOTHING);
});
