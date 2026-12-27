/**
 * Integration test (real local DB, real routes, real git): Bots v1, a Bot is
 * a primary agent (flag `kortix_v2_ux`, projects/lib/agent-bots/).
 *
 * People: OWNER (account owner, project manager: holds `project.agent.write`),
 * A and B (project members with a grant on the `ledger` agent), OUTSIDER (a
 * project member with no agent grant).
 *
 * - The roster: the primary agents only; a non-primary agent is never a Bot.
 * - A person with no grant on the agent gets `404 bot_not_found`.
 * - A member creates a Personal Bot (the agent block lands in kortix.yaml, a
 *   profile row names them owner); a member's Team Bot is `403 bot_forbidden`.
 * - PATCH upserts the profile switches; another member cannot reach the Bot.
 * - Chat (the session create faked): two concurrent opens make one session;
 *   B gets a chat of their own; a changed identity rotates with one pointer note;
 *   an unknown identity (a prompt file not read) keeps the session. The
 *   route (`POST /bots/:botId/chat`) opens the threaded chat: it creates no
 *   session (integration-agent-chat-threads.test.ts covers the threads).
 * - Runs: a child run of the chat lists for the Bot and in `/bot-runs`, and
 *   leaves `/bot-runs` when the caller's grant on the Bot is taken away.
 * - The agent gate and the prompt file scope ask the request's own actor; a
 *   prompt file outside the caller's file scope is neither served nor written.
 * - A create that stopped after its config write resumes on retry.
 * - Flag off: `403 feature_disabled`; a retired route: `410 bot_route_retired`.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { accountMembers, accounts, projectMembers, roleAssignments, projectSessionRuntimeContexts, projectSessions, projects, sessionLifecycleCommands, sessionPendingQuestions } from '@kortix/db';
import { agentChatRuns, agentChats, agentProfiles } from '@kortix/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import * as agentFolderModule from '../drives/agent-folder';
import { sessionAgentFolder } from '../drives/agent-folder';
import { runGrantExpirySweepOnce } from '../iam/expiry-sweeper';
import { app } from '../index';
import { ensureAgentChat, serializeAgentChat, type AgentChatDeps } from '../projects/lib/agent-bots/chat';
import { writeBotBlock } from '../projects/lib/agent-bots/agent-write';
import { grantBotToPerson, grantBotToWorkspace, setBotVisibility } from '../projects/lib/agent-bots/grants';
import { finishBotProfile, releaseBotProfileOwner, reserveBotProfile } from '../projects/lib/agent-bots/profiles';
import { getAgentBot, listAgentBots, listAllAgentBotRuns, openAgentBotChat } from '../projects/lib/agent-bots/service';
import { CAPABILITY_CHAIN_MAX_DEPTH, sessionWithheldCapabilities } from '../connectors/kortix-agent/agent-capabilities-db';
import { actorForUser } from '../iam/actor';
import { deleteResourceGrant, listResourceGrants } from '../iam/resource-grants';
import { recordAgentChatChildRun } from '../projects/lib/agent-bots/runs';
import { AGENT_CHAT_VERSION_CONTEXT_KEY } from '../projects/lib/agent-bots/session-hooks';
import { invalidateProjectMirror } from '../projects/git/mirror';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';

const MANIFEST = `kortix_version: 3
default_agent: helper
project:
  name: agent-bots
agents:
  ledger:
    title: Ledger
    description: Keeps the books.
    primary: true
    prompt: You keep the books.
    tools: "*"
  helper:
    prompt: You help.
    tools: "*"
  big-desk:
    title: Big Desk
    primary: true
    prompt_file: prompts/big-desk.md
    tools: "*"
  vault-keeper:
    prompt_file: prompts/vault-keeper.md
    tools: "*"
  peek:
    title: Peek
    primary: true
    prompt_file: prompts/vault-keeper.md
    tools: "*"
`;
const VAULT_PROMPT = 'You hold the synthetic vault notes.\n';
/** Larger than the git text read takes (10 MiB): the prompt read fails, as a storage error would. */
const UNREADABLE_PROMPT = 'x'.repeat(10 * 1024 * 1024 + 1);

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const FLAG_OFF_PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const A = crypto.randomUUID();
const B = crypto.randomUUID();
const OUTSIDER = crypto.randomUUID();
const USERS = [OWNER, A, B, OUTSIDER];
const keys: Record<string, string> = {};
let upstream: LocalGitUpstream;

async function req(method: string, path: string, userId: string, body?: unknown, project = PROJECT) {
  const res = await app.request(`/v1/projects/${project}${path}`, {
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

const committedManifest = () => execFileSync('git', ['--git-dir', upstream.repoUrl, 'show', 'main:kortix.yaml'], { encoding: 'utf8' });

beforeAll(async () => {
  upstream = createLocalGitUpstream('agent-bots', { 'kortix.yaml': MANIFEST, 'prompts/big-desk.md': UNREADABLE_PROMPT, 'prompts/vault-keeper.md': VAULT_PROMPT });
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'agent-bots-test' });
  await db.insert(projects).values([
    { splitPending: true, projectId: PROJECT, accountId: ACCOUNT, name: 'agent-bots', repoUrl: upstream.repoUrl, metadata: { experimental: { kortix_v2_ux: true } } },
    { splitPending: true, projectId: FLAG_OFF_PROJECT, accountId: ACCOUNT, name: 'agent-bots-off', repoUrl: upstream.repoUrl, metadata: {} },
  ]);
  for (const id of USERS) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  }
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' as const, isSuperAdmin: false },
    ...[A, B, OUTSIDER].map((userId) => ({ userId, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false })),
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: ACCOUNT, projectId: PROJECT, userId: OWNER, projectRole: 'manager' as const },
    ...[A, B, OUTSIDER].map((userId) => ({ accountId: ACCOUNT, projectId: PROJECT, userId, projectRole: 'member' as const })),
    { accountId: ACCOUNT, projectId: FLAG_OFF_PROJECT, userId: A, projectRole: 'member' as const },
  ]);
  for (const userId of [A, B]) await grantBotToPerson({ accountId: ACCOUNT, projectId: PROJECT, slug: 'ledger', userId, grantedBy: OWNER });
  for (const id of USERS) {
    keys[id] = (await createAccountToken({ accountId: ACCOUNT, userId: id, name: 'agent-bots-test', agentGrant: null as any })).secretKey;
  }
});

afterAll(async () => {
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  for (const id of USERS) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
  upstream.remove();
});

describe('the roster and access', () => {
  test('a member with a grant sees the primary agent only, with use and no configure', async () => {
    const res = await req('GET', '/bots', A);
    expect(res.status).toBe(200);
    const ids = res.body.bots.map((bot: { bot_id: string }) => bot.bot_id);
    expect(ids).toEqual(['ledger']);
    expect(res.body.bots[0]).toMatchObject({
      bot_id: 'ledger',
      agent_name: 'ledger',
      name: 'Ledger',
      description: 'Keeps the books.',
      instructions: 'You keep the books.',
      instructions_unavailable: false,
      owner_user_id: '',
      visibility: 'private',
      status: 'idle',
      access: { use: true, configure: false, share: false },
      memory_paths: { bot: '/Agents/ledger/Memory' },
      blocked_connectors: [],
      drive_enabled: true,
      drive_path: '/Agents/ledger',
      capabilities_limited: false,
    });
  });

  test('a non-primary agent is no Bot, also when it is the default agent', async () => {
    expect((await req('GET', '/bots/helper', OWNER)).body).toMatchObject({ code: 'bot_not_found' });
  });

  test('a config that cannot be read now is 503, never "gone" or the starter agent; the next read works', async () => {
    const away = `${upstream.repoUrl}.away`;
    renameSync(upstream.repoUrl, away);
    invalidateProjectMirror(PROJECT);
    try {
      for (const [method, path] of [['GET', '/bots/ledger'], ['GET', '/bots'], ['POST', '/bots/ledger/chat?threads=1']] as const) {
        expect(await req(method, path, A)).toMatchObject({ status: 503, body: { code: 'manifest_read' } });
      }
    } finally {
      renameSync(away, upstream.repoUrl);
    }
    expect((await req('GET', '/bots', A)).body.bots.map((bot: { bot_id: string }) => bot.bot_id)).toEqual(['ledger']);
  }, 60_000);

  test('a person without a grant on the agent gets bot_not_found', async () => {
    const res = await req('GET', '/bots/ledger', OUTSIDER);
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'bot_not_found' });
    expect((await req('GET', '/bots', OUTSIDER)).body.bots).toEqual([]);
    expect((await req('POST', '/bots/ledger/chat', OUTSIDER)).status).toBe(404);
  });

  test('an agent writer configures every Bot', async () => {
    expect((await req('GET', '/bots/ledger', OWNER)).body.access).toEqual({ use: true, configure: true, share: true });
  });

  test("the agent gate asks the request's own actor, not one rebuilt from the user id", async () => {
    const project = await projectRow();
    // The same user, a credential that runs no agent of A's: the list follows the credential.
    const narrowed = { userId: A, iam: actorForUser(OUTSIDER, ACCOUNT), mayWriteAgents: false, sessionId: null, sessionBound: false };
    expect((await listAgentBots(project, narrowed, { archived: false })).map((entry) => entry.bot_id)).toEqual([]);
  });
});

describe('create', () => {
  test('a member creates a Personal Bot: a primary agent block, a grant to them, a profile naming them owner', async () => {
    const res = await req('POST', '/bots', A, { name: 'Notes Keeper', description: 'Takes notes.', instructions: 'You take notes.' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      bot_id: 'notes-keeper',
      name: 'Notes Keeper',
      owner_user_id: A,
      personal: true,
      visibility: 'private',
      access: { use: true, configure: true, share: true },
      drive_enabled: true,
    });
    const manifest = committedManifest();
    expect(manifest).toContain('notes-keeper:');
    expect(manifest).toMatch(/notes-keeper:[\s\S]*primary: true/);
    const [profile] = await db.select().from(agentProfiles).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'notes-keeper')));
    expect(profile).toMatchObject({ ownerUserId: A, driveEnabled: true, capabilities: [] });
  });

  test('a new Bot starts with the capabilities the workspace has on at create time, as an explicit list', async () => {
    const profileOf = async (agentName: string) =>
      (await db.select().from(agentProfiles).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, agentName))))[0];
    await db.update(projects).set({ metadata: { experimental: { kortix_v2_ux: true, agent_vault: true, agent_payments: false } } }).where(eq(projects.projectId, PROJECT));
    try {
      const vault = await req('POST', '/bots', A, { name: 'Vault Clerk' });
      expect(vault.status).toBe(201);
      expect((await profileOf('vault-clerk'))?.capabilities).toEqual(['vault']);
      expect(vault.body.capabilities).toEqual(['vault']);
      // A flag turned on later is not added: the list stays as it was written.
      await db.update(projects).set({ metadata: { experimental: { kortix_v2_ux: true, agent_vault: true, agent_payments: true } } }).where(eq(projects.projectId, PROJECT));
      expect((await req('GET', '/bots/vault-clerk', A)).body.capabilities).toEqual(['vault']);
      // No capability flag on: an empty list.
      await db.update(projects).set({ metadata: { experimental: { kortix_v2_ux: true } } }).where(eq(projects.projectId, PROJECT));
      const none = await req('POST', '/bots', A, { name: 'Plain Clerk' });
      expect(none.status).toBe(201);
      expect((await profileOf('plain-clerk'))?.capabilities).toEqual([]);
    } finally {
      await db.update(projects).set({ metadata: { experimental: { kortix_v2_ux: true } } }).where(eq(projects.projectId, PROJECT));
    }
  });

  test('the same name again gets the next free slug', async () => {
    const res = await req('POST', '/bots', A, { name: 'Notes Keeper' });
    expect(res.status).toBe(201);
    expect(res.body.bot_id).toBe('notes-keeper-2');
  });

  test('a member creating a Team Bot is refused; an agent writer may', async () => {
    const refused = await req('POST', '/bots', A, { name: 'Team Desk', visibility: 'workspace' });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'bot_forbidden' });
    const ok = await req('POST', '/bots', OWNER, { name: 'Team Desk', visibility: 'workspace' });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ bot_id: 'team-desk', visibility: 'workspace', owner_user_id: '', personal: false });
    // The whole workspace holds it: a member with no person grant sees it.
    expect((await req('GET', '/bots/team-desk', OUTSIDER)).body.access).toMatchObject({ use: true, configure: false });
  });

  test('a create whose config write fails leaves only the restrictive profile (capabilities [], its owner) and no Bot', async () => {
    // A pre-receive hook refuses every push, so the config write fails after the profile step.
    const hook = join(upstream.repoUrl, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    try {
      const res = await req('POST', '/bots', A, { name: 'Blocked Desk' });
      expect(res.status).toBeGreaterThanOrEqual(400);
    } finally {
      rmSync(hook);
    }
    const [profile] = await db.select().from(agentProfiles).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'blocked-desk')));
    expect(profile).toMatchObject({ capabilities: [], ownerUserId: A });
    expect(committedManifest()).not.toContain('blocked-desk:');
    // The row a failed create leaves is no earlier agent: a retry gets the same slug, and the row becomes the new Bot's.
    const retry = await req('POST', '/bots', A, { name: 'Blocked Desk' });
    expect(retry.status).toBe(201);
    expect(retry.body.bot_id).toBe('blocked-desk');
    const [retried] = await db.select().from(agentProfiles).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'blocked-desk')));
    expect(retried).toMatchObject({ capabilities: [], ownerUserId: A });
  });

  test('a new Bot never takes the slug of a profile left by an earlier agent of the same name', async () => {
    await db.insert(agentProfiles).values({ projectId: PROJECT, agentName: 'old-desk', ownerUserId: null, driveEnabled: true, capabilities: ['vault'] });
    const res = await req('POST', '/bots', A, { name: 'Old Desk' });
    expect(res.status).toBe(201);
    expect(res.body.bot_id).toBe('old-desk-2');
    const [old] = await db.select().from(agentProfiles).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'old-desk')));
    expect(old).toMatchObject({ capabilities: ['vault'], ownerUserId: null });
    const [created] = await db.select().from(agentProfiles).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'old-desk-2')));
    expect(created).toMatchObject({ capabilities: [], ownerUserId: A });
  });

  test("a new Bot never takes the slug of an earlier agent's chat or agent grant", async () => {
    await db.insert(agentChats).values({ projectId: PROJECT, agentName: 'gone-desk', userId: B });
    expect((await req('POST', '/bots', A, { name: 'Gone Desk' })).body.bot_id).toBe('gone-desk-2');
    await grantBotToPerson({ accountId: ACCOUNT, projectId: PROJECT, slug: 'granted-desk', userId: B, grantedBy: OWNER });
    expect((await req('POST', '/bots', A, { name: 'Granted Desk' })).body.bot_id).toBe('granted-desk-2');
  });

  test('another member does not see a Personal Bot', async () => {
    expect((await req('GET', '/bots/notes-keeper', B)).status).toBe(404);
  });

  // The agent config route refuses the same caller: the right to edit agents never opens one their scope hides.
  test('a Bot the scope of an agent writer hides is not listed and does not read', async () => {
    const project = await projectRow();
    const writer = { userId: B, iam: actorForUser(B, ACCOUNT), mayWriteAgents: true, sessionId: null, sessionBound: false };
    expect((await listAgentBots(project, writer, { archived: true })).map((entry) => entry.bot_id)).not.toContain('notes-keeper');
    await expect(getAgentBot(project, writer, 'notes-keeper')).rejects.toMatchObject({ status: 404, code: 'bot_not_found' });
  });

  test('a create that stopped after its config write resumes on retry: the same slug, its grant, its owner', async () => {
    const project = await projectRow();
    // The first try: the profile reserved and the agent block written, then the request ended before the grant.
    await reserveBotProfile(PROJECT, 'half-desk', A);
    await writeBotBlock({ project, actor: actorForUser(A, ACCOUNT), slug: 'half-desk', create: true, block: { title: 'Half Desk', prompt: 'You half.' } });
    const retry = await req('POST', '/bots', A, { name: 'Half Desk' });
    expect(retry.status).toBe(201);
    expect(retry.body).toMatchObject({ bot_id: 'half-desk', owner_user_id: A, access: { use: true, configure: true } });
    // Another member's create of the same name is a new Bot.
    expect((await req('POST', '/bots', B, { name: 'Half Desk' })).body.bot_id).toBe('half-desk-2');
  });

  test("a create holds the reservation before it writes: another creator's reservation is refused and never finished", async () => {
    expect(await reserveBotProfile(PROJECT, 'race-desk', A)).toBe(true);
    // A second creator with a stale roster picked the same slug: no reservation, so nothing of theirs is written.
    expect(await reserveBotProfile(PROJECT, 'race-desk', OWNER)).toBe(false);
    expect(await finishBotProfile(PROJECT, 'race-desk', null, OWNER, [])).toBe(false);
    const [row] = await db.select().from(agentProfiles).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'race-desk')));
    expect(row).toMatchObject({ ownerUserId: A, capabilities: [] });
    // The creator's own retry holds it again and finishes it.
    expect(await reserveBotProfile(PROJECT, 'race-desk', A)).toBe(true);
    expect(await finishBotProfile(PROJECT, 'race-desk', A, A, [])).toBe(true);
  });

  test('a Team Bot whose profile was edited before the finish keeps the edit and drops the creator as owner', async () => {
    expect(await reserveBotProfile(PROJECT, 'edit-desk', OWNER)).toBe(true);
    await grantBotToWorkspace({ accountId: ACCOUNT, projectId: PROJECT, slug: 'edit-desk', grantedBy: OWNER });
    await db.update(agentProfiles).set({ capabilities: ['vault'] }).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'edit-desk')));
    expect(await finishBotProfile(PROJECT, 'edit-desk', null, OWNER, [])).toBe(false);
    // Another person's release changes nothing.
    await releaseBotProfileOwner(PROJECT, 'edit-desk', A);
    expect((await db.select().from(agentProfiles).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'edit-desk'))))[0]?.ownerUserId).toBe(OWNER);
    await releaseBotProfileOwner(PROJECT, 'edit-desk', OWNER);
    const [row] = await db.select().from(agentProfiles).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'edit-desk')));
    expect(row).toMatchObject({ ownerUserId: null, capabilities: ['vault'] });
  });

  test('a Team create made Personal before its finish keeps the creator as owner', async () => {
    expect(await reserveBotProfile(PROJECT, 'flip-desk', OWNER)).toBe(true);
    await grantBotToWorkspace({ accountId: ACCOUNT, projectId: PROJECT, slug: 'flip-desk', grantedBy: OWNER });
    // A concurrent update makes it Personal: the workspace grant goes, the creator stays owner.
    await setBotVisibility({ accountId: ACCOUNT, projectId: PROJECT, slug: 'flip-desk', visibility: 'private', ownerUserId: OWNER, grantedBy: OWNER });
    expect(await finishBotProfile(PROJECT, 'flip-desk', null, OWNER, [])).toBe(false);
    await releaseBotProfileOwner(PROJECT, 'flip-desk', OWNER);
    const [row] = await db.select().from(agentProfiles).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'flip-desk')));
    expect(row).toMatchObject({ ownerUserId: OWNER, capabilities: [] });
  });

  test('a retry never adopts an agent made outside Bots: no owner on its profile is no pending create', async () => {
    const project = await projectRow();
    // An agent writer made it in kortix.yaml and turned every capability off; it has no grant.
    await writeBotBlock({ project, actor: actorForUser(OWNER, ACCOUNT), slug: 'plain-desk', create: true, block: { title: 'Plain Desk', prompt: 'You plain.' } });
    await db.insert(agentProfiles).values({ projectId: PROJECT, agentName: 'plain-desk', ownerUserId: null, driveEnabled: true, capabilities: [] });
    const res = await req('POST', '/bots', OWNER, { name: 'Plain Desk', visibility: 'workspace', instructions: 'You are new.' });
    expect(res.status).toBe(201);
    expect(res.body.bot_id).toBe('plain-desk-2');
    expect((await listResourceGrants(PROJECT)).some((grant) => grant.resourceType === 'agent' && grant.resourceId === 'plain-desk')).toBe(false);
  });

  test("a stale create never narrows another Bot's profile", async () => {
    expect(await reserveBotProfile(PROJECT, 'notes-keeper', B)).toBe(false);
    const [profile] = await db.select().from(agentProfiles).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'notes-keeper')));
    expect(profile).toMatchObject({ ownerUserId: A, driveEnabled: true, capabilities: [] });
    await db.update(agentProfiles).set({ capabilities: ['vault'] }).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'notes-keeper')));
    await reserveBotProfile(PROJECT, 'notes-keeper', A);
    const [kept] = await db.select().from(agentProfiles).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'notes-keeper')));
    expect(kept?.capabilities).toEqual(['vault']);
    await db.update(agentProfiles).set({ capabilities: [] }).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'notes-keeper')));
  });
});

describe('update', () => {
  test('the owner upserts the profile switches', async () => {
    const res = await req('PATCH', '/bots/notes-keeper', A, { drive_enabled: false, capabilities: [] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ drive_enabled: false, capabilities: [], capabilities_limited: true });
    const [profile] = await db.select().from(agentProfiles).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'notes-keeper')));
    expect(profile).toMatchObject({ driveEnabled: false, ownerUserId: A });
  });

  test('a profile row is created for an agent that had none', async () => {
    const res = await req('PATCH', '/bots/ledger', OWNER, { drive_enabled: false });
    expect(res.status).toBe(200);
    const [profile] = await db.select().from(agentProfiles).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'ledger')));
    expect(profile).toMatchObject({ driveEnabled: false, ownerUserId: null, capabilities: null });
  });

  test('a member who may use but not configure is refused', async () => {
    const res = await req('PATCH', '/bots/ledger', A, { description: 'x' });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'bot_forbidden' });
  });

  test('a capability the owner cannot see now (its workspace flag is off) survives a capabilities save', async () => {
    await db.update(agentProfiles).set({ capabilities: ['vault'] }).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'notes-keeper')));
    const res = await req('PATCH', '/bots/notes-keeper', A, { capabilities: [] });
    expect(res.status).toBe(200);
    const [profile] = await db.select().from(agentProfiles).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'notes-keeper')));
    expect(profile?.capabilities).toEqual(['vault']);
  });

  test('a member who may not make a Team Bot changes nothing, the rest of the PATCH included', async () => {
    const before = committedManifest();
    const res = await req('PATCH', '/bots/notes-keeper', A, { description: 'Changed.', visibility: 'workspace' });
    expect(res.status).toBe(403);
    expect(committedManifest()).toBe(before);
  });

  test('a Team Bot made Personal by an agent writer gets an owner: that writer', async () => {
    const res = await req('PATCH', '/bots/team-desk', OWNER, { visibility: 'private' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ visibility: 'private', owner_user_id: OWNER });
    const [profile] = await db.select().from(agentProfiles).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'team-desk')));
    expect(profile?.ownerUserId).toBe(OWNER);
  });

  test('a prompt file that cannot be read: instructions_unavailable, and any instructions write is refused with nothing written', async () => {
    const got = await req('GET', '/bots/big-desk', OWNER);
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ instructions: '', instructions_unavailable: true });
    const before = committedManifest();
    for (const instructions of ['', 'New instructions.']) {
      const res = await req('PATCH', '/bots/big-desk', OWNER, { instructions, description: 'Changed.' });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'bot_prompt_unreadable' });
    }
    expect(committedManifest()).toBe(before);
    expect(execFileSync('git', ['--git-dir', upstream.repoUrl, 'show', 'main:prompts/big-desk.md'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })).toBe(UNREADABLE_PROMPT);
    // A change without instructions still lands.
    expect((await req('PATCH', '/bots/big-desk', OWNER, { capabilities: [] })).status).toBe(200);
  });

  test("a prompt file outside the caller's file scope is neither served nor written", async () => {
    // A owns Peek; its prompt_file is the file of `vault-keeper`, an agent A may not run.
    await grantBotToPerson({ accountId: ACCOUNT, projectId: PROJECT, slug: 'peek', userId: A, grantedBy: OWNER });
    await db.insert(agentProfiles).values({ projectId: PROJECT, agentName: 'peek', ownerUserId: A, driveEnabled: true, capabilities: null });
    const got = await req('GET', '/bots/peek', A);
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ instructions: '', instructions_unavailable: true });
    expect(JSON.stringify(got.body)).not.toContain('synthetic vault notes');
    const res = await req('PATCH', '/bots/peek', A, { instructions: 'Overwritten.' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'bot_prompt_unreadable' });
    expect(execFileSync('git', ['--git-dir', upstream.repoUrl, 'show', 'main:prompts/vault-keeper.md'], { encoding: 'utf8' })).toBe(VAULT_PROMPT);
    // An agent writer whose scope covers the file reads it.
    expect((await req('GET', '/bots/peek', OWNER)).body).toMatchObject({ instructions: VAULT_PROMPT, instructions_unavailable: false });
  });

  test('the owner renames the Bot: the title lands in kortix.yaml', async () => {
    const res = await req('PATCH', '/bots/notes-keeper', A, { name: 'Scribe' });
    expect(res.status).toBe(200);
    expect(committedManifest()).toContain('title: Scribe');
  });
});

/** The chat create, faked: the real one needs a model and a sandbox. One session per idempotency key, as the lifecycle queue dedupes. */
const createdByKey = new Map<string, string>();
const createCalls: string[] = [];
const CHAT_VERSION = 'v-test';
const fakeCreate = (async (command: { idempotencyKey?: string | null; userId: string }) => {
  const key = command.idempotencyKey!;
  createCalls.push(key);
  let sessionId = createdByKey.get(key);
  if (!sessionId) {
    sessionId = crypto.randomUUID();
    createdByKey.set(key, sessionId);
    await db.insert(projectSessions).values({
      sessionId,
      accountId: ACCOUNT,
      projectId: PROJECT,
      branchName: sessionId,
      agentName: 'ledger',
      status: 'running',
      createdBy: command.userId,
      visibility: 'private',
      spaceId: null,
      metadata: {},
    });
    const context = { [AGENT_CHAT_VERSION_CONTEXT_KEY]: CHAT_VERSION };
    await db.insert(projectSessionRuntimeContexts).values({ sessionId, context, byteSize: JSON.stringify(context).length });
  }
  return { row: { sessionId } };
}) as unknown as NonNullable<AgentChatDeps['createSession']>;
const chatDeps: AgentChatDeps = { createSession: fakeCreate, stopSession: (async () => ({ status: 200 })) as never, holdsLiveTurn: async () => false };
const bot = { slug: 'ledger', name: 'Ledger', version: CHAT_VERSION };
const projectRow = async () => (await db.select().from(projects).where(eq(projects.projectId, PROJECT)))[0]!;

describe('chat', () => {
  test('two concurrent opens make one session; B gets a chat of their own', async () => {
    const project = await projectRow();
    const [first, second] = await Promise.all([ensureAgentChat(project, A, bot, chatDeps), ensureAgentChat(project, A, bot, chatDeps)]);
    expect(first.session_id).toBeTruthy();
    expect(second.session_id).toBe(first.session_id);
    expect(first).toMatchObject({ bot_id: 'ledger', generation: 1, member_count: 1, previous_session_ids: [] });
    const chats = await db.select().from(agentChats).where(and(eq(agentChats.projectId, PROJECT), eq(agentChats.agentName, 'ledger'), eq(agentChats.userId, A)));
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({ currentSessionId: first.session_id, generation: 1 });
    const runs = await db.select().from(agentChatRuns).where(eq(agentChatRuns.chatId, chats[0]!.chatId));
    expect(runs.map((run) => [run.sessionId, run.trigger])).toEqual([[first.session_id, 'chat']]);

    // A later open keeps the session: same identity, no create.
    const calls = createCalls.length;
    expect((await ensureAgentChat(project, A, bot, chatDeps)).session_id).toBe(first.session_id);
    expect(createCalls.length).toBe(calls);

    const other = await ensureAgentChat(project, B, bot, chatDeps);
    expect(other.session_id).not.toBe(first.session_id);
    expect(other.generation).toBe(1);
  });

  test('a changed identity replaces the session: generation 2, the old one listed, one hidden pointer note queued', async () => {
    const project = await projectRow();
    const before = await ensureAgentChat(project, A, bot, chatDeps);
    const after = await ensureAgentChat(project, A, { ...bot, version: 'v-other' }, chatDeps);
    expect(after.generation).toBe(2);
    expect(after.session_id).not.toBe(before.session_id);
    expect(after.previous_session_ids).toEqual([before.session_id]);
    const notes = await db
      .select({ key: sessionLifecycleCommands.idempotencyKey, payload: sessionLifecycleCommands.payload })
      .from(sessionLifecycleCommands)
      .where(eq(sessionLifecycleCommands.idempotencyKey, `agent-chat-pointer:${after.session_id}`));
    expect(notes).toHaveLength(1);
    expect(JSON.stringify(notes[0]!.payload)).toContain(before.session_id);
    const [oldRun] = await db.select().from(agentChatRuns).where(eq(agentChatRuns.sessionId, before.session_id));
    expect(oldRun?.status).toBe('done');
  });

  test('a pointer note whose delivery failed for good is queued again on the next open', async () => {
    const project = await projectRow();
    // The test create stamps `bot.version` on every session, so `bot` is the current version here.
    const kept = await ensureAgentChat(project, A, bot, chatDeps);
    expect(kept.generation).toBe(2);
    await db
      .update(sessionLifecycleCommands)
      .set({ status: 'dead_lettered' })
      .where(eq(sessionLifecycleCommands.idempotencyKey, `agent-chat-pointer:${kept.session_id}`));
    expect((await ensureAgentChat(project, A, bot, chatDeps)).session_id).toBe(kept.session_id);
    const retry = await db
      .select({ payload: sessionLifecycleCommands.payload })
      .from(sessionLifecycleCommands)
      .where(eq(sessionLifecycleCommands.idempotencyKey, `agent-chat-pointer:${kept.session_id}:retry-1`));
    expect(retry).toHaveLength(1);
    expect(JSON.stringify(retry[0]!.payload)).toContain(kept.previous_session_ids[0]!);
  });

  test('an open question holds the session through a changed version; once answered, the next open rotates', async () => {
    const project = await projectRow();
    const [chat] = await db.select().from(agentChats).where(and(eq(agentChats.projectId, PROJECT), eq(agentChats.agentName, 'ledger'), eq(agentChats.userId, A)));
    const sessionId = chat!.currentSessionId!;
    const [question] = await db
      .insert(sessionPendingQuestions)
      .values({ accountId: ACCOUNT, projectId: PROJECT, sessionId, requestId: 'wire_hold', questions: [{ question: 'Which tone?' }] })
      .returning();
    try {
      const calls = createCalls.length;
      const held = await ensureAgentChat(project, A, { ...bot, version: 'v-held' }, chatDeps);
      expect(held.session_id).toBe(sessionId);
      expect(createCalls.length).toBe(calls);
      await db.update(sessionPendingQuestions).set({ answeredAt: new Date().toISOString(), answers: [['Short']] }).where(eq(sessionPendingQuestions.id, question!.id));
      const moved = await ensureAgentChat(project, A, { ...bot, version: 'v-held' }, chatDeps);
      expect(moved.session_id).not.toBe(sessionId);
    } finally {
      await db.delete(sessionPendingQuestions).where(eq(sessionPendingQuestions.id, question!.id));
    }
  });

  test('an unknown version (a prompt file not read) keeps the session: no rotation, no create', async () => {
    const project = await projectRow();
    const [chat] = await db.select().from(agentChats).where(and(eq(agentChats.projectId, PROJECT), eq(agentChats.agentName, 'ledger'), eq(agentChats.userId, A)));
    const calls = createCalls.length;
    const kept = await ensureAgentChat(project, A, { ...bot, version: null }, chatDeps);
    expect(kept.session_id).toBe(chat!.currentSessionId!);
    expect(kept.generation).toBe(chat!.generation);
    expect(createCalls.length).toBe(calls);
  });

  test('a session with no version stamp (created while the prompt was unreadable) is kept and stamped; a later edit rotates it', async () => {
    const project = await projectRow();
    const [chat] = await db.select().from(agentChats).where(and(eq(agentChats.projectId, PROJECT), eq(agentChats.agentName, 'ledger'), eq(agentChats.userId, A)));
    const sessionId = chat!.currentSessionId!;
    await db.update(projectSessionRuntimeContexts).set({ context: {}, byteSize: 2 }).where(eq(projectSessionRuntimeContexts.sessionId, sessionId));
    try {
      const calls = createCalls.length;
      const kept = await ensureAgentChat(project, A, { ...bot, version: 'v-readable-again' }, chatDeps);
      expect(kept.session_id).toBe(sessionId);
      expect(kept.generation).toBe(chat!.generation);
      expect(createCalls.length).toBe(calls);
      // The open wrote the current stamp, so a later prompt or model edit is a different stamp.
      const [row] = await db.select().from(projectSessionRuntimeContexts).where(eq(projectSessionRuntimeContexts.sessionId, sessionId));
      expect(row?.context).toEqual({ [AGENT_CHAT_VERSION_CONTEXT_KEY]: 'v-readable-again' });
      expect(row?.byteSize).toBeGreaterThanOrEqual(JSON.stringify(row?.context).length);
      const rotated = await ensureAgentChat(project, A, { ...bot, version: 'v-edited' }, chatDeps);
      expect(rotated.session_id).not.toBe(sessionId);
      expect(rotated.generation).toBe(chat!.generation + 1);
      expect(rotated.previous_session_ids[0]).toBe(sessionId);
    } finally {
      const context = { [AGENT_CHAT_VERSION_CONTEXT_KEY]: CHAT_VERSION };
      await db.update(projectSessionRuntimeContexts).set({ context, byteSize: JSON.stringify(context).length }).where(eq(projectSessionRuntimeContexts.sessionId, sessionId));
    }
  });

  test('a switch that fails after the create never stops the created session; the next open reuses its create key', async () => {
    const project = await projectRow();
    const stopped: string[] = [];
    const createKeys: string[] = [];
    // A NUL byte is no valid text value: the generation switch fails after the create returned.
    const broken = crypto.randomUUID() + '\u0000';
    const deps: AgentChatDeps = {
      createSession: (async (command: { idempotencyKey?: string | null }) => {
        createKeys.push(command.idempotencyKey!);
        return { row: { sessionId: broken } };
      }) as unknown as NonNullable<AgentChatDeps['createSession']>,
      stopSession: (async (input: { sessionId: string }) => {
        stopped.push(input.sessionId);
        return { status: 200 };
      }) as never,
      holdsLiveTurn: async () => false,
    };
    const switchBot = { slug: 'switch-desk', name: 'Switch Desk', version: CHAT_VERSION };
    await expect(ensureAgentChat(project, B, switchBot, deps)).rejects.toThrow();
    await expect(ensureAgentChat(project, B, switchBot, deps)).rejects.toThrow();
    expect(stopped).toEqual([]);
    expect(createKeys).toHaveLength(2);
    expect(createKeys[1]).toBe(createKeys[0]);
    const [chat] = await db.select().from(agentChats).where(and(eq(agentChats.projectId, PROJECT), eq(agentChats.agentName, 'switch-desk'), eq(agentChats.userId, B)));
    expect(chat).toMatchObject({ currentSessionId: null, generation: 0 });
  });

  test('a staged session whose switch never committed is not an earlier chat', async () => {
    const [current, earlier, staged] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const [chat] = await db.insert(agentChats).values({ projectId: PROJECT, agentName: 'staged-desk', userId: B, currentSessionId: current, generation: 2 }).returning();
    await db.insert(agentChatRuns).values([
      { chatId: chat!.chatId, sessionId: earlier, trigger: 'chat', status: 'done', createdAt: new Date(Date.now() - 120_000) },
      { chatId: chat!.chatId, sessionId: current, trigger: 'chat', status: 'running', createdAt: new Date(Date.now() - 60_000) },
      { chatId: chat!.chatId, sessionId: staged, trigger: 'chat', status: 'running' },
    ]);
    expect((await serializeAgentChat(chat!)).previous_session_ids).toEqual([earlier]);
  });

  test('the HTTP route with ?threads=1 opens the threaded chat: no session is created or replaced, the session from before threads stays listed', async () => {
    const [before] = await db.select().from(agentChats).where(and(eq(agentChats.projectId, PROJECT), eq(agentChats.agentName, 'ledger'), eq(agentChats.userId, B)));
    const sessionsBefore = await db.select({ sessionId: projectSessions.sessionId }).from(projectSessions).where(eq(projectSessions.projectId, PROJECT));
    // B's chat runs on version v-test and the route computes the real identity: the old open rotated here, the threaded open does not.
    const res = await req('POST', '/bots/ledger/chat?threads=1', B);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ bot_id: 'ledger', chat_id: before!.chatId, session_id: before!.currentSessionId, generation: 1, workers: [], member_count: 1 });
    // With no worker yet, `session_id` names the session from before threads: it is not repeated as an older one.
    expect(res.body.previous_session_ids).not.toContain(before!.currentSessionId);
    const [after] = await db.select().from(agentChats).where(eq(agentChats.chatId, before!.chatId));
    expect([after!.currentSessionId, after!.generation]).toEqual([before!.currentSessionId, before!.generation]);
    const sessionsAfter = await db.select({ sessionId: projectSessions.sessionId }).from(projectSessions).where(eq(projectSessions.projectId, PROJECT));
    expect(sessionsAfter.length).toBe(sessionsBefore.length);
  });

  test('the chat sessions stay out of the root session list', async () => {
    const [chat] = await db.select().from(agentChats).where(and(eq(agentChats.projectId, PROJECT), eq(agentChats.agentName, 'ledger'), eq(agentChats.userId, A)));
    const list = await req('GET', '/sessions?parent=root', A);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain(chat!.currentSessionId!);
  });

  test('with kortix_v2_ux turned off, the chat sessions list at the root again', async () => {
    const [chat] = await db.select().from(agentChats).where(and(eq(agentChats.projectId, PROJECT), eq(agentChats.agentName, 'ledger'), eq(agentChats.userId, A)));
    await db.update(projects).set({ metadata: {} }).where(eq(projects.projectId, PROJECT));
    try {
      const list = await req('GET', '/sessions?parent=root', A);
      expect(list.status).toBe(200);
      expect(JSON.stringify(list.body)).toContain(chat!.currentSessionId!);
    } finally {
      await db.update(projects).set({ metadata: { experimental: { kortix_v2_ux: true } } }).where(eq(projects.projectId, PROJECT));
    }
  });

  test('a session credential never opens a chat: 403 bot_forbidden, no row written', async () => {
    const project = await projectRow();
    const actor = { userId: OWNER, iam: actorForUser(OWNER, ACCOUNT), mayWriteAgents: true, sessionId: crypto.randomUUID(), sessionBound: true };
    await expect(openAgentBotChat(project, actor, 'ledger')).rejects.toMatchObject({ status: 403, code: 'bot_forbidden' });
    const rows = await db.select().from(agentChats).where(and(eq(agentChats.projectId, PROJECT), eq(agentChats.userId, OWNER)));
    expect(rows).toEqual([]);
  });

  test('read with no chat yet: 204, no chat row created', async () => {
    const res = await req('POST', '/bots/ledger/read', OWNER);
    expect(res.status).toBe(204);
    const rows = await db.select().from(agentChats).where(and(eq(agentChats.projectId, PROJECT), eq(agentChats.userId, OWNER)));
    expect(rows).toEqual([]);
  });

  test('read marks the chat read', async () => {
    const res = await req('POST', '/bots/ledger/read', A);
    expect(res.status).toBe(204);
    const [chat] = await db.select().from(agentChats).where(and(eq(agentChats.projectId, PROJECT), eq(agentChats.agentName, 'ledger'), eq(agentChats.userId, A)));
    expect(chat?.lastReadAt).toBeInstanceOf(Date);
  });

  test("runs: a child run lists for the Bot and for all the caller's chats", async () => {
    const [chat] = await db.select().from(agentChats).where(and(eq(agentChats.projectId, PROJECT), eq(agentChats.agentName, 'ledger'), eq(agentChats.userId, A)));
    const child = crypto.randomUUID();
    await db.insert(projectSessions).values({
      sessionId: child, accountId: ACCOUNT, projectId: PROJECT, branchName: child, agentName: 'ledger', status: 'running',
      createdBy: A, visibility: 'private', spaceId: null, metadata: {}, parentSessionId: chat!.currentSessionId,
    });
    await recordAgentChatChildRun({ projectMetadata: { experimental: { kortix_v2_ux: true } }, sessionId: child, parentSessionId: chat!.currentSessionId!, brief: 'Total the invoices. Then report.' });
    const runs = (await req('GET', '/bots/ledger/runs', A)).body.runs;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ bot_id: 'ledger', session_id: child, trigger: 'child', status: 'running', title: 'Total the invoices.' });
    expect((await req('GET', '/bot-runs', A)).body.runs.map((run: { session_id: string }) => run.session_id)).toEqual([child]);
    expect((await req('GET', '/bot-runs', B)).body.runs).toEqual([]);
    expect((await req('GET', '/bots/ledger', A)).body).toMatchObject({ working_count: 1, sessions_count: 1, status: 'working' });
  });

  test("runs, counts and the preview show only the sessions the request's credential may open", async () => {
    const project = await projectRow();
    const seesNone = { userId: A, iam: actorForUser(A, ACCOUNT), mayWriteAgents: false, sessionId: null, sessionBound: false, visibleSessions: async () => new Set<string>() };
    expect(await listAllAgentBotRuns(project, seesNone)).toEqual([]);
    expect(await getAgentBot(project, seesNone, 'ledger')).toMatchObject({ working_count: 0, sessions_count: 0, last_message: null, unread: false, chat_session_id: null });
    const seesAll = { ...seesNone, visibleSessions: async (ids: readonly string[]) => new Set(ids) };
    expect(await listAllAgentBotRuns(project, seesAll)).toHaveLength(1);
    const [chat] = await db.select().from(agentChats).where(and(eq(agentChats.projectId, PROJECT), eq(agentChats.agentName, 'ledger'), eq(agentChats.userId, A)));
    expect(chat?.currentSessionId).toBeTruthy();
    expect(await getAgentBot(project, seesAll, 'ledger')).toMatchObject({ working_count: 1, sessions_count: 1, chat_session_id: chat!.currentSessionId });
  });

  test('runs: a Bot the caller may configure but not use lists no run', async () => {
    const project = await projectRow();
    const configureOnly = { userId: A, iam: actorForUser(A, ACCOUNT), mayWriteAgents: true, sessionId: null, sessionBound: false };
    const grant = (await listResourceGrants(PROJECT)).find((row) => row.resourceType === 'agent' && row.resourceId === 'ledger' && row.principalId === A);
    await deleteResourceGrant(grant!.grantId, PROJECT, ACCOUNT);
    try {
      expect(await listAllAgentBotRuns(project, configureOnly)).toEqual([]);
    } finally {
      await grantBotToPerson({ accountId: ACCOUNT, projectId: PROJECT, slug: 'ledger', userId: A, grantedBy: OWNER });
    }
  });

  test("runs: a Bot whose grant was taken away lists no run in /bot-runs", async () => {
    const grant = (await listResourceGrants(PROJECT)).find((row) => row.resourceType === 'agent' && row.resourceId === 'ledger' && row.principalId === A);
    expect(grant).toBeDefined();
    await deleteResourceGrant(grant!.grantId, PROJECT, ACCOUNT);
    try {
      expect((await req('GET', '/bot-runs', A)).body.runs).toEqual([]);
      expect((await req('GET', '/bots/ledger/runs', A)).status).toBe(404);
    } finally {
      await grantBotToPerson({ accountId: ACCOUNT, projectId: PROJECT, slug: 'ledger', userId: A, grantedBy: OWNER });
    }
    expect((await req('GET', '/bot-runs', A)).body.runs).toHaveLength(1);
  });

  test("the agent folder of a person's session closes when the person's grant on the Bot is taken away", async () => {
    const [chat] = await db.select().from(agentChats).where(and(eq(agentChats.projectId, PROJECT), eq(agentChats.agentName, 'ledger'), eq(agentChats.userId, A)));
    const sessionId = chat!.currentSessionId!;
    // An earlier test switched ledger's folder off.
    await db.update(agentProfiles).set({ driveEnabled: true }).where(and(eq(agentProfiles.projectId, PROJECT), eq(agentProfiles.agentName, 'ledger')));
    expect(await sessionAgentFolder(PROJECT, sessionId)).toBe('/Agents/ledger');
    const grant = (await listResourceGrants(PROJECT)).find((row) => row.resourceType === 'agent' && row.resourceId === 'ledger' && row.principalId === A);
    await deleteResourceGrant(grant!.grantId, PROJECT, ACCOUNT);
    try {
      expect(await sessionAgentFolder(PROJECT, sessionId)).toBeNull();
    } finally {
      await grantBotToPerson({ accountId: ACCOUNT, projectId: PROJECT, slug: 'ledger', userId: A, grantedBy: OWNER });
    }
    expect(await sessionAgentFolder(PROJECT, sessionId)).toBe('/Agents/ledger');
  });

  test("a person's grant on the Bot lapses: the expiry sweep closes the folder and follows the agent's running boxes", async () => {
    const [chat] = await db.select().from(agentChats).where(and(eq(agentChats.projectId, PROJECT), eq(agentChats.agentName, 'ledger'), eq(agentChats.userId, A)));
    const sessionId = chat!.currentSessionId!;
    expect(await sessionAgentFolder(PROJECT, sessionId)).toBe('/Agents/ledger');
    const grant = (await listResourceGrants(PROJECT)).find((row) => row.resourceType === 'agent' && row.resourceId === 'ledger' && row.principalId === A);
    await db
      .update(roleAssignments)
      .set({ expiresAt: sql`now() - interval '1 minute'`, updatedAt: sql`now() - interval '2 minutes'` })
      .where(eq(roleAssignments.assignmentId, grant!.grantId));
    const follow = spyOn(agentFolderModule, 'onAgentGrantChange');
    try {
      await runGrantExpirySweepOnce();
      expect(follow.mock.calls).toContainEqual([PROJECT, 'ledger']);
      expect(await sessionAgentFolder(PROJECT, sessionId)).toBeNull();
    } finally {
      follow.mockRestore();
      await deleteResourceGrant(grant!.grantId, PROJECT, ACCOUNT);
      await grantBotToPerson({ accountId: ACCOUNT, projectId: PROJECT, slug: 'ledger', userId: A, grantedBy: OWNER });
    }
    expect(await sessionAgentFolder(PROJECT, sessionId)).toBe('/Agents/ledger');
  });
});

describe('capabilities along a spawn chain', () => {
  test('a chain deeper than the walk withholds every capability whose flag is on (fail closed)', async () => {
    const metadata = { experimental: { kortix_v2_ux: true, agent_vault: true } };
    const ids = Array.from({ length: CAPABILITY_CHAIN_MAX_DEPTH + 2 }, () => crypto.randomUUID());
    // ids[0] is the root; each next session was spawned by the one before it (the server-written edge).
    await db.insert(projectSessions).values(
      ids.map((sessionId, index) => ({
        sessionId, accountId: ACCOUNT, projectId: PROJECT, branchName: sessionId, agentName: 'helper', status: 'running' as const,
        createdBy: A, visibility: 'private' as const, spaceId: null,
        parentSessionId: index === 0 ? null : ids[index - 1]!,
        metadata: index === 0 ? {} : { spawned_by_session: ids[index - 1]! },
      })),
    );
    expect(await sessionWithheldCapabilities(PROJECT, ids[ids.length - 1]!, metadata)).toEqual(['vault']);
    // Within the walk, an agent with no list withholds nothing.
    expect(await sessionWithheldCapabilities(PROJECT, ids[CAPABILITY_CHAIN_MAX_DEPTH]!, metadata)).toEqual([]);
  });
});

describe('needs you count', () => {
  test("with the feed's by_bot passed, the count and the waiting status come from it, read once per list", async () => {
    const project = await projectRow();
    let calls = 0;
    const actor = {
      userId: A,
      iam: actorForUser(A, ACCOUNT),
      mayWriteAgents: false,
      sessionId: null,
      sessionBound: false,
      needsYouByBot: async () => {
        calls += 1;
        return { ledger: 3 };
      },
    };
    const [ledger] = (await listAgentBots(project, actor, { archived: false })).filter((entry) => entry.bot_id === 'ledger');
    expect(ledger).toMatchObject({ needs_you_count: 3, open_inbox_count: 3, status: 'waiting' });
    expect(calls).toBe(1);
  });
});

describe('flag off and retired routes', () => {
  test('flag off: 403 feature_disabled, no row written', async () => {
    const res = await req('GET', '/bots', A, undefined, FLAG_OFF_PROJECT);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'feature_disabled' });
    expect((await req('POST', '/bots/ledger/archive', A, undefined, FLAG_OFF_PROJECT)).status).toBe(403);
    const rows = await db.select().from(agentChats).where(eq(agentChats.projectId, FLAG_OFF_PROJECT));
    expect(rows).toEqual([]);
  });

  test('a retired v0 route answers 410 bot_route_retired', async () => {
    for (const [method, path] of [
      ['POST', '/bots/ledger/archive'],
      ['GET', '/bots/ledger/inbox'],
      ['GET', '/bots/ledger/members'],
      ['GET', '/bots/ledger/channels'],
    ] as const) {
      const res = await req(method, path, A);
      expect(res.status).toBe(410);
      expect(res.body).toMatchObject({ code: 'bot_route_retired' });
    }
  });
});
