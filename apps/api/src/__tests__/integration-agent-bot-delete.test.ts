/**
 * Integration test (real local DB, real routes, real git): deleting Bots
 * (`DELETE /bots/:botId`, projects/lib/agent-bots/agent-remove.ts).
 *
 * - One delete takes the block, its triggers and its prompt file out in one
 *   commit, drops the trigger rows and pauses the agent's reminders. Its chat
 *   stays, and a new Bot of the same name never takes its slug.
 * - Many deletes at once, with a create and an edit running beside them, all
 *   succeed, in fewer commits than deletes. A repeat of a delete is safe.
 * - A refused delete (the default agent, triggers the caller may not delete)
 *   changes nothing and stops no other delete.
 * - A member deletes their own Personal Bot and nobody else's.
 * - A person who may edit agents changes and deletes only the agents their scope shows.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { accountMembers, accounts, iamRoleActions, iamRoles, projectMembers, projectTriggerRuntime, projects } from '@kortix/db';
import { agentChats } from '@kortix/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { app } from '../index';
import { grantBotToPerson } from '../projects/lib/agent-bots/grants';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';

const block = (name: string, extra = '') => `  ${name}:\n    title: ${name}\n    primary: true\n    prompt: You are ${name}.\n    tools: "*"\n${extra}`;
const BURST = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
const MANIFEST = `kortix_version: 3
default_agent: helper
project:
  name: agent-bot-delete
agents:
  # The desk everyone starts at.
${block('helper')}  ledger:
    title: Ledger
    primary: true
    prompt_file: prompts/ledger.md
    tools: "*"
  sharer:
    title: Sharer
    primary: true
    prompt_file: prompts/shared.md
    tools: "*"
  keeper:
    title: Keeper
    primary: true
    prompt_file: prompts/shared.md
    tools: "*"
${block('starter')}${BURST.map((name) => block(name)).join('')}triggers:
  - slug: ledger-daily
    type: cron
    cron: "0 9 * * *"
    agent: ledger
    prompt: Close the day.
  - slug: starter-daily
    type: cron
    cron: "0 9 * * *"
    agent: starter
    prompt: Start the day.
  - slug: helper-daily
    type: cron
    cron: "0 9 * * *"
    prompt: Help.
`;

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const MEMBER = crypto.randomUUID();
/** Holds `project.agent.write` through a custom role, and runs only the agents granted to them. */
const EDITOR = crypto.randomUUID();
const USERS = [OWNER, MEMBER, EDITOR];
const keys: Record<string, string> = {};
let upstream: LocalGitUpstream;

async function req(method: string, path: string, userId: string, body?: unknown) {
  const res = await app.request(`/v1/workspaces/${PROJECT}${path}`, {
    method,
    headers: { Authorization: `Bearer ${keys[userId]}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const git = (...args: string[]) => execFileSync('git', ['--git-dir', upstream.repoUrl, ...args], { encoding: 'utf8' });
const committed = () => git('show', 'main:kortix.yaml');
const files = () => git('ls-tree', '-r', '--name-only', 'main').trim().split('\n');
const commits = () => Number(git('rev-list', '--count', 'main'));
const listed = async (userId = OWNER) => (await req('GET', '/bots', userId)).body.bots.map((bot: { bot_id: string }) => bot.bot_id) as string[];

beforeAll(async () => {
  upstream = createLocalGitUpstream('agent-bot-delete', { 'kortix.yaml': MANIFEST, 'prompts/ledger.md': 'You keep the books.\n', 'prompts/shared.md': 'You share.\n' });
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'agent-bot-delete-test' });
  await db.insert(projects).values({ splitPending: true, projectId: PROJECT, accountId: ACCOUNT, name: 'agent-bot-delete', repoUrl: upstream.repoUrl, metadata: { experimental: { kortix_v2_ux: true } } });
  for (const id of USERS) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  }
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' as const, isSuperAdmin: false },
    { userId: MEMBER, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false },
    { userId: EDITOR, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: ACCOUNT, projectId: PROJECT, userId: OWNER, projectRole: 'manager' as const },
    { accountId: ACCOUNT, projectId: PROJECT, userId: MEMBER, projectRole: 'member' as const },
  ]);
  const roleId = crypto.randomUUID();
  await db.insert(iamRoles).values({ roleId, accountId: ACCOUNT, key: `editor-${roleId.slice(0, 8)}`, name: 'Agent editor', scopeType: 'project' });
  await db.insert(iamRoleActions).values(['project.read', 'project.session.start', 'project.agent.write'].map((action) => ({ roleId, action })));
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    values (${ACCOUNT}, 'user', ${EDITOR}, ${roleId}, 'project', ${PROJECT})`);
  for (const id of USERS) keys[id] = (await createAccountToken({ accountId: ACCOUNT, userId: id, name: 'agent-bot-delete-test', agentGrant: null as any })).secretKey;
});

afterAll(async () => {
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  for (const id of USERS) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
  upstream.remove();
});

const runtimeRow = (slug: string, spec: Record<string, unknown>, sessionId: string | null = null) => ({
  projectId: PROJECT, accountId: ACCOUNT, slug, triggerType: 'cron' as const, enabled: true, sessionId, nextFireAt: new Date(Date.now() + 3_600_000), scheduleSpec: { slug, type: 'cron', ...spec },
});
const runtime = async (slug: string) => (await db.select().from(projectTriggerRuntime).where(and(eq(projectTriggerRuntime.projectId, PROJECT), eq(projectTriggerRuntime.slug, slug))))[0];

describe('one delete', () => {
  test('takes the agent, its trigger and its prompt file out in one commit; its chat stays and its slug is not used again', async () => {
    const reminder = `reminder.${'a'.repeat(12)}`;
    const wake = `trigger.${'b'.repeat(12)}`;
    await db.insert(agentChats).values({ projectId: PROJECT, agentName: 'ledger', userId: MEMBER });
    await db.insert(projectTriggerRuntime).values([
      runtimeRow('ledger-daily', { agent: 'ledger' }),
      runtimeRow('helper-daily', { agent: 'default' }),
      runtimeRow(wake, { agent: 'ledger' }),
      runtimeRow(reminder, { agent: 'ledger', reminder: { createdAt: new Date().toISOString() } }),
    ]);
    const before = commits();
    const res = await req('DELETE', '/bots/ledger', OWNER);
    expect(res).toEqual({ status: 200, body: { bot_id: 'ledger', removed_triggers: ['ledger-daily'] } });
    expect(commits()).toBe(before + 1);
    const manifest = committed();
    expect(manifest).not.toContain('ledger');
    expect(manifest).toContain('helper-daily');
    expect(manifest).toContain('# The desk everyone starts at.');
    expect(files()).not.toContain('prompts/ledger.md');
    // The next list read does not name it.
    expect(await listed()).not.toContain('ledger');
    expect((await req('GET', '/bots/ledger', OWNER)).body).toMatchObject({ code: 'bot_not_found' });

    expect(await runtime('ledger-daily')).toBeUndefined();
    expect(await runtime(wake)).toBeUndefined();
    expect(await runtime('helper-daily')).toMatchObject({ enabled: true });
    expect(await runtime(reminder)).toMatchObject({ enabled: false, nextFireAt: null });
    expect(await db.select().from(agentChats).where(and(eq(agentChats.projectId, PROJECT), eq(agentChats.agentName, 'ledger')))).toHaveLength(1);
    expect((await req('POST', '/bots', OWNER, { name: 'Ledger' })).body.bot_id).toBe('ledger-2');
  });

  test('a prompt file another agent names stays', async () => {
    expect((await req('DELETE', '/bots/sharer', OWNER)).status).toBe(200);
    expect(files()).toContain('prompts/shared.md');
    expect((await req('GET', '/bots/keeper', OWNER)).body.instructions).toBe('You share.\n');
  });
});

describe('many deletes at once', () => {
  test('eight deletes, a repeat, a create and an edit side by side all succeed, in fewer commits than writes', async () => {
    const before = commits();
    const [deletes, repeat, created, edited] = await Promise.all([
      Promise.all(BURST.map((slug) => req('DELETE', `/bots/${slug}`, OWNER))),
      req('DELETE', '/bots/one', OWNER),
      req('POST', '/bots', OWNER, { name: 'Born Meanwhile' }),
      req('PATCH', '/bots/keeper', OWNER, { description: 'Edited meanwhile.' }),
    ]);
    expect(deletes.map((res) => res.status)).toEqual(BURST.map(() => 200));
    expect(repeat.status).toBe(200);
    expect(created.status).toBe(201);
    expect(edited.status).toBe(200);
    const manifest = committed();
    for (const slug of BURST) expect(manifest).not.toContain(`  ${slug}:`);
    expect(manifest).toContain('born-meanwhile:');
    expect(manifest).toContain('Edited meanwhile.');
    expect(commits() - before).toBeLessThan(BURST.length);
    expect((await listed()).filter((slug) => BURST.includes(slug))).toEqual([]);
  });
});

describe('refusals', () => {
  test('the default agent is refused while My Kortix is off, and the delete beside it goes through', async () => {
    await req('POST', '/bots', OWNER, { name: 'Beside' });
    const [refused, ok] = await Promise.all([req('DELETE', '/bots/helper', OWNER), req('DELETE', '/bots/beside', OWNER)]);
    expect(refused).toMatchObject({ status: 409, body: { code: 'bot_is_default' } });
    expect(ok.status).toBe(200);
    expect(committed()).toContain('default_agent: helper');
    expect(committed()).not.toContain('beside:');
  });

  test("a member deletes their own Personal Bot, not a colleague's, and an unknown Bot is 404", async () => {
    expect((await req('POST', '/bots', MEMBER, { name: 'Mine' })).body.bot_id).toBe('mine');
    expect((await req('DELETE', '/bots/keeper', MEMBER)).body).toMatchObject({ code: 'bot_not_found' });
    await grantBotToPerson({ accountId: ACCOUNT, projectId: PROJECT, slug: 'keeper', userId: MEMBER, grantedBy: OWNER });
    expect(await req('DELETE', '/bots/keeper', MEMBER)).toMatchObject({ status: 403, body: { code: 'bot_forbidden' } });
    expect((await req('DELETE', '/bots/mine', MEMBER)).status).toBe(200);
    expect((await req('DELETE', '/bots/nobody', OWNER)).status).toBe(404);
    expect((await req('DELETE', '/bots/mykortix', OWNER)).status).toBe(404);
  });

  test('a person who may edit agents never reads, changes or deletes one their scope hides, and does for one granted to them', async () => {
    expect((await req('POST', '/bots', OWNER, { name: 'Closed' })).body.bot_id).toBe('closed');
    // Granted to one person: closed to everyone else.
    await db.execute(sql`delete from kortix.role_assignments where scope_id = ${PROJECT} and object_type = 'agent' and object_id = 'closed'`);
    await grantBotToPerson({ accountId: ACCOUNT, projectId: PROJECT, slug: 'closed', userId: MEMBER, grantedBy: OWNER });
    const before = commits();
    expect(await req('DELETE', '/bots/closed', EDITOR)).toMatchObject({ status: 404, body: { code: 'bot_not_found' } });
    for (const change of [{ description: 'Taken over.' }, { visibility: 'workspace' }, { drive_enabled: false }]) {
      expect(await req('PATCH', '/bots/closed', EDITOR, change)).toMatchObject({ status: 404, body: { code: 'bot_not_found' } });
    }
    expect((await req('PUT', '/bots/closed/tabs', EDITOR, { tabs: [] })).status).toBe(404);
    expect((await req('GET', '/bots/closed', EDITOR)).status).toBe(404);
    expect(commits()).toBe(before);
    expect(committed()).toContain('closed:');
    // The workspace owner still manages it.
    expect((await req('PATCH', '/bots/closed', OWNER, { description: 'Kept.' })).status).toBe(200);
    await grantBotToPerson({ accountId: ACCOUNT, projectId: PROJECT, slug: 'closed', userId: EDITOR, grantedBy: OWNER });
    expect((await req('PATCH', '/bots/closed', EDITOR, { description: 'Mine to edit.' })).status).toBe(200);
    expect((await req('DELETE', '/bots/closed', EDITOR)).status).toBe(200);
  });

  test('with My Kortix on, deleting the default agent makes My Kortix the default', async () => {
    const work = createWorktreeEdit((text) => text.replace('agents:\n', 'builtin_agents:\n  my_kortix: true\nagents:\n'));
    expect(work).toContain('my_kortix: true');
    // The next read sees the push: a create reads the head for its edit.
    await req('PATCH', '/bots/keeper', OWNER, { description: 'After the push.' });
    expect(await req('DELETE', '/bots/mykortix', OWNER)).toMatchObject({ status: 403, body: { code: 'bot_forbidden' } });
    expect((await req('DELETE', '/bots/helper', OWNER)).status).toBe(200);
    expect(committed()).toContain('default_agent: mykortix');
    const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, PROJECT));
    expect(row!.metadata).toMatchObject({ default_agent: 'mykortix' });
  });
});

/** Commit an edit of kortix.yaml on the remote, as a push from outside. Returns the new text. */
function createWorktreeEdit(edit: (text: string) => string): string {
  const next = edit(committed());
  const blob = execFileSync('git', ['--git-dir', upstream.repoUrl, 'hash-object', '-w', '--stdin'], { input: next, encoding: 'utf8' }).trim();
  const tree = git('ls-tree', 'main').trim().split('\n').map((line) => (line.endsWith('\tkortix.yaml') ? `100644 blob ${blob}\tkortix.yaml` : line)).join('\n');
  const treeSha = execFileSync('git', ['--git-dir', upstream.repoUrl, 'mktree'], { input: `${tree}\n`, encoding: 'utf8' }).trim();
  const commit = execFileSync('git', ['--git-dir', upstream.repoUrl, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit-tree', treeSha, '-p', 'main', '-m', 'push'], { encoding: 'utf8' }).trim();
  git('update-ref', 'refs/heads/main', commit);
  return next;
}
