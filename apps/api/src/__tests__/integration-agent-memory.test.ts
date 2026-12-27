/**
 * Integration test (real local DB, real routes, fake Drive volume): an agent's
 * own memory (`agent:<slug>`, `Bot.memory_layer_keys.bot`).
 *
 * - The roster names the layer; the key opens `/Agents/<slug>/Memory`.
 * - A person who may use an agent that reads files reads its pages and writes none; its owner
 *   adds, edits and deletes them; anyone else gets 404, so do an agent that is
 *   no sidebar agent and a workspace with `kortix_v2_ux` off.
 * - A session that mounts the agent's folder lists the pages at its turn, at
 *   the mounted path; a session that mounts none lists nothing.
 * - With `memory_v2` on, the same key opens the agent's store in workspace memory.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, accounts, projectMembers, projects, projectSessions, sessionSandboxes } from '@kortix/db';
import { agentProfiles } from '@kortix/db/schema';
import { eq, sql } from 'drizzle-orm';
import { config } from '../config';
import { ensureProjectDrive } from '../drives/service';
import { app } from '../index';
import { memoryTurnContext } from '../memory/turn-context';
import { recordThreadLoad, threadUsage } from '../memory/thread-loads';
import { setVolumeOpsForTests } from '../memory/volume-ops';
import { grantBotToPerson } from '../projects/lib/agent-bots/grants';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';
import { FakeVolume } from './helpers/memory-fake-volume';

// This lane has no Platinum key; the fake volume stands in for the Drive, which needs one.
(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';

const MANIFEST = `kortix_version: 3
default_agent: helper
project:
  name: agent-memory
agents:
  ledger:
    title: Ledger
    primary: true
    prompt: You keep the books.
    kortix_permissions: all
    tools: "*"
  helper:
    prompt: You help.
    tools: "*"
`;

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OFF_PROJECT = crypto.randomUUID();
const V2_PROJECT = crypto.randomUUID();
/** Owns the agent (its profile), not the workspace. */
const AGENT_OWNER = crypto.randomUUID();
const USER = crypto.randomUUID();
const OUTSIDER = crypto.randomUUID();
/** May write the workspace's agents, owns none and is no admin. */
const EDITOR = crypto.randomUUID();
const ADMIN = crypto.randomUUID();
const PEOPLE = [ADMIN, AGENT_OWNER, USER, OUTSIDER, EDITOR];
const CHAT = crypto.randomUUID();
const PLAIN = crypto.randomUUID();
const keys: Record<string, string> = {};
const volume = new FakeVolume();
let upstream: LocalGitUpstream;

async function req(method: string, path: string, userId: string, body?: unknown, project = PROJECT) {
  const res = await app.request(`/v1/workspaces/${project}${path}`, {
    method,
    headers: { Authorization: `Bearer ${keys[userId]}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

beforeAll(async () => {
  setVolumeOpsForTests(volume);
  upstream = createLocalGitUpstream('agent-memory', { 'kortix.yaml': MANIFEST });
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'agent-memory-test' });
  const made = { made_at: new Date().toISOString(), git_sha: 'a'.repeat(40) };
  await db.insert(projects).values([
    { splitPending: true, projectId: PROJECT, accountId: ACCOUNT, name: 'agent-memory', repoUrl: upstream.repoUrl, metadata: { experimental: { kortix_v2_ux: true, drives: true } } },
    { splitPending: true, projectId: OFF_PROJECT, accountId: ACCOUNT, name: 'agent-memory-off', repoUrl: upstream.repoUrl, metadata: { experimental: { drives: true } } },
    { splitPending: true, projectId: V2_PROJECT, accountId: ACCOUNT, name: 'agent-memory-v2', repoUrl: upstream.repoUrl, metadata: { experimental: { kortix_v2_ux: true, drives: true, memory_v2: true, config_volume: true }, project_folder: made } },
  ]);
  for (const id of PEOPLE) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  }
  await insertIntoView(db, accountMembers, PEOPLE.map((userId) => ({ userId, accountId: ACCOUNT, accountRole: userId === ADMIN ? ('owner' as const) : ('member' as const), isSuperAdmin: false })));
  await insertIntoView(db, projectMembers, [
    ...[PROJECT, OFF_PROJECT, V2_PROJECT].map((projectId) => ({ accountId: ACCOUNT, projectId, userId: ADMIN, projectRole: 'manager' as const })),
    ...[AGENT_OWNER, USER, OUTSIDER].map((userId) => ({ accountId: ACCOUNT, projectId: PROJECT, userId, projectRole: 'member' as const })),
    { accountId: ACCOUNT, projectId: PROJECT, userId: EDITOR, projectRole: 'editor' as const },
  ]);
  for (const userId of [AGENT_OWNER, USER, EDITOR]) await grantBotToPerson({ accountId: ACCOUNT, projectId: PROJECT, slug: 'ledger', userId, grantedBy: ADMIN });
  await db.insert(agentProfiles).values({ projectId: PROJECT, agentName: 'ledger', ownerUserId: AGENT_OWNER });
  for (const id of PEOPLE) keys[id] = (await createAccountToken({ accountId: ACCOUNT, userId: id, name: 'agent-memory-test', agentGrant: null as any })).secretKey;
  const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
  await ensureProjectDrive(ACCOUNT, OFF_PROJECT);
  await ensureProjectDrive(ACCOUNT, V2_PROJECT);
  await db.insert(projectSessions).values(
    [CHAT, PLAIN].map((sessionId, n) => ({ sessionId, accountId: ACCOUNT, projectId: PROJECT, branchName: `m${n}`, createdBy: USER, agentName: 'ledger', visibility: 'private' as const })),
  );
  const mount = { driveId: drive.driveId, kind: 'project', mountPath: '/drives/agent', readOnly: false, subdir: '/Agents/ledger', role: 'drive' };
  await db.insert(sessionSandboxes).values([
    { sandboxId: CHAT, sessionId: CHAT, accountId: ACCOUNT, projectId: PROJECT, externalId: `box-${CHAT}`, status: 'active', metadata: { driveMounts: [mount] } },
    { sandboxId: PLAIN, sessionId: PLAIN, accountId: ACCOUNT, projectId: PROJECT, externalId: `box-${PLAIN}`, status: 'active', metadata: { driveMounts: [] } },
  ]);
  // What a session of the agent saved through its mount.
  volume.put('/Agents/ledger/Memory/closing-the-month.md', '# Closing the month\n\nReconcile the bank first.\n');
  volume.put('/Agents/ledger/Files/report.md', '# Report\n');
  volume.put('/Agents/helper/Memory/hidden.md', '# Hidden\n');
  volume.put('/Project/Memory/agents/ledger/stored.md', '# Stored in the workspace\n');
});

afterAll(async () => {
  setVolumeOpsForTests(null);
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  for (const id of PEOPLE) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
  upstream.remove();
});

const LAYER = '/memory/layers/agent:ledger';

describe('reading an agent’s memory', () => {
  test('the roster names the layer, and it holds the pages of the agent’s own folder only', async () => {
    const { body } = await req('GET', '/bots', USER);
    expect(body.bots.find((bot: any) => bot.bot_id === 'ledger').memory_layer_keys).toEqual({ bot: 'agent:ledger', mine: '' });
    expect((await req('GET', LAYER, USER)).body).toMatchObject({ layer_id: 'agent:ledger', folder: '/Agents/ledger/Memory', can_write: false, read_only: false });
    const pages = await req('GET', `${LAYER}/pages`, USER);
    expect(pages.body.pages.map((page: any) => page.title)).toEqual(['Closing the month']);
  });

  test('someone without the agent, an agent that is no sidebar agent, and the flag off all answer 404', async () => {
    expect((await req('GET', LAYER, OUTSIDER)).status).toBe(404);
    expect((await req('GET', '/memory/layers/agent:helper', ADMIN)).status).toBe(404);
    expect((await req('GET', LAYER, ADMIN, undefined, OFF_PROJECT)).status).toBe(404);
    for (const key of ['agent:..', 'agent:ledger%2F..', 'agent:Ledger', 'agent:']) {
      expect((await req('GET', `/memory/layers/${key}/pages`, ADMIN)).status, key).toBeGreaterThanOrEqual(400);
    }
  });
});

describe('writing an agent’s memory', () => {
  test('a person who may only use the agent adds, edits and deletes nothing', async () => {
    const [page] = (await req('GET', `${LAYER}/pages`, USER)).body.pages;
    expect((await req('POST', `${LAYER}/notes`, USER, { text: 'Not mine to add' })).status).toBe(403);
    expect((await req('PATCH', `/memory/pages/${page.page_id}`, USER, { base_version: 1, body: 'x' })).status).toBe(403);
    expect((await req('DELETE', `/memory/pages/${page.page_id}`, USER)).status).toBe(403);
    expect(volume.files.get('/Agents/ledger/Memory/closing-the-month.md')?.text).toContain('Reconcile the bank first.');
  });

  test('whoever the roster lets configure the agent may write its memory: the settings never open a row that refuses them', async () => {
    for (const userId of [ADMIN, AGENT_OWNER, EDITOR, USER]) {
      const bot = (await req('GET', '/bots', userId)).body.bots.find((entry: any) => entry.bot_id === 'ledger');
      expect((await req('GET', LAYER, userId)).body.can_write).toBe(bot.access.configure);
    }
    expect((await req('GET', LAYER, EDITOR)).body.can_write).toBe(true);
  });

  test('its owner adds a page, edits it and deletes it; the agent reads the same files', async () => {
    const note = await req('POST', `${LAYER}/notes`, AGENT_OWNER, { text: 'Invoices are due in 14 days' });
    expect(note.status).toBeLessThan(300);
    const listed = (await req('GET', `${LAYER}/pages`, AGENT_OWNER)).body.pages;
    expect(listed).toHaveLength(2);
    const added = listed.find((page: any) => page.title !== 'Closing the month');
    const path = [...volume.files.keys()].find((key) => key.startsWith('/Agents/ledger/Memory/') && !key.endsWith('closing-the-month.md'))!;
    expect(volume.files.get(path)?.text).toContain('Invoices are due in 14 days');

    const open = (await req('GET', `/memory/pages/${added.page_id}`, AGENT_OWNER)).body;
    const edited = await req('PATCH', `/memory/pages/${added.page_id}`, AGENT_OWNER, { base_version: (open.page ?? open).version_no, body: 'Invoices are due in 30 days' });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(volume.files.get(path)?.text).toContain('30 days');

    expect((await req('DELETE', `/memory/pages/${added.page_id}`, AGENT_OWNER)).status).toBeLessThan(300);
    expect((await req('GET', `${LAYER}/pages`, AGENT_OWNER)).body.pages.map((page: any) => page.title)).toEqual(['Closing the month']);
  });
});

describe('the agent’s turn', () => {
  test('lists its pages at the mounted path; a session with no agent folder lists none', async () => {
    const context = JSON.stringify(await memoryTurnContext(PROJECT, CHAT, USER));
    expect(context).toContain('/drives/agent/Memory');
    expect(context).toContain('closing-the-month.md');
    expect(context).toContain('Your own memory');
    expect(context).not.toContain('report.md');
    expect(JSON.stringify(await memoryTurnContext(PROJECT, PLAIN, USER)) ?? '').not.toContain('closing-the-month');
  });

  test('"used memory" names the agent’s pages to who may read them, and to nobody else', async () => {
    await recordThreadLoad(CHAT, (await memoryTurnContext(PROJECT, CHAT, USER))!.loaded);
    const usage = await req('GET', `/sessions/${CHAT}/memory-usage`, USER);
    expect(usage.body.layers.map((layer: any) => [layer.layer_key, layer.pages.map((page: any) => page.title)])).toEqual([['agent:ledger', ['closing the month']]]);
    expect((await threadUsage(CHAT, OUTSIDER)).layers).toEqual([]);
  });
});

test('with memory_v2 on, the key opens the agent’s store in workspace memory', async () => {
  const layer = await req('GET', LAYER, ADMIN, undefined, V2_PROJECT);
  expect(layer.body).toMatchObject({ folder: '/Project/Memory/agents/ledger', can_write: true });
  expect((await req('GET', `${LAYER}/pages`, ADMIN, undefined, V2_PROJECT)).body.pages.map((page: any) => page.title)).toEqual(['Stored in the workspace']);
});
