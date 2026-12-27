import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { accountMembers, accountSessionActivity, accountTokens, oauthAccessTokens, oauthClients, roleAssignments, serviceAccounts, sessionSandboxes, projectSessions } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { createScopedKortix } from '../../../../packages/sdk/src/node/server';
import type { WorkspaceEvent as ClientEvent } from '../../../../packages/sdk/src/index';
import { db, withDbTransaction } from '../shared/db';
import { invalidateIamCacheForUser } from '../iam/cache-invalidation';
import { startConfigBaseMoveBroadcast, stopConfigBaseMoveBroadcast } from '../shared/pg-broadcast';
import { createAccountToken, validateAccountTokenById, validateAccountTokenByIdForHeldRun } from '../repositories/account-tokens';
import { runInProcess } from '../shared/in-process-caller';
import { createServiceAccount } from '../repositories/service-accounts';
import { hashSecretKey } from '../shared/crypto';
import { appendEvent, appendEvents, listEvents } from './log';
import { localTestDatabaseUrl, removeSeeded, seedProject, seedSession, type SeededProject } from '../__tests__/helpers/integration-fixtures';
import { deleteFromView, insertIntoView } from '../__tests__/helpers/compat-views';
import { app } from '../app';
import { browserSession } from '../__tests__/helpers/browser-session';
import { config } from '../config';
import { accountsView, updateAccountRows } from '../workspaces/rows';
import { decodeSupabaseJwtPayload } from '../shared/jwt-verify';
import { __setJwtLivenessLoaderForTests, __setSessionLivenessLoaderForTests } from '../shared/jwt-liveness';

let project: SeededProject;
let userId: string;
let token: string;
let tokenId: string;
let home: string;
let server: ReturnType<typeof Bun.serve>;
const root = resolve(import.meta.dir, '../../../..');

beforeAll(async () => {
  localTestDatabaseUrl();
  project = await seedProject('client-tail');
  userId = crypto.randomUUID();
  await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${`${userId}@example.test`})`);
  await insertIntoView(db, accountMembers, { accountId: project.account_id, userId, accountRole: 'owner' });
  const minted = await createAccountToken({ accountId: project.account_id, userId, name: 'tail-fixture' });
  token = minted.secretKey;
  tokenId = minted.tokenId;
  await startConfigBaseMoveBroadcast();
  home = await mkdtemp(join(tmpdir(), 'event-tail-'));
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, fetch: request => app.fetch(request) });
});
afterAll(async () => {
  await server?.stop(true);
  await stopConfigBaseMoveBroadcast();
  if (project) await removeSeeded([project]);
  if (userId) await db.execute(sql`delete from auth.users where id = ${userId}::uuid`);
  if (home) await rm(home, { recursive: true, force: true });
});

async function fixture(hidden: number, mixed = false) {
  const subject = crypto.randomUUID();
  const input = { type: 'fixture.tail.marker', source: 'fixture', subject };
  const anchor = await appendEvent(project.project_id, input);
  if (!anchor.event) throw new Error('Missing anchor');
  const rows = await appendEvents(project.project_id, [
    ...(mixed ? [input] : []),
    ...Array.from({ length: hidden }, () => ({ ...input, audience: ['runs'], data: { private: true } })),
    input, input,
  ]);
  const visible = rows.flatMap(row => row.event && !row.event.audience ? [row.event] : []);
  // The log deliberately waits behind every open transaction in the cluster.
  // Wait for that horizon, not for the client under test, before measuring delivery.
  const last = visible.at(-1);
  if (!last) throw new Error('Missing visible control');
  const deadline = Date.now() + 15_000;
  // Descending history reads do not apply the tail's transaction horizon.
  // Probe forward from the preceding control instead, skipping earlier pages.
  const previous = visible.at(-2);
  if (!previous) throw new Error('Missing preceding visible control');
  while (!(await listEvents(project.project_id, { after: previous.cursor, limit: 1, subject, audiences: 'all' })).some(row => row.id === last.id)) {
    if (Date.now() >= deadline) throw new Error('Fixture is still behind the transaction horizon');
    await Bun.sleep(20);
  }
  return { after: anchor.event.cursor, subject, expected: visible.map(row => ({ id: row.id, cursor: row.cursor })) };
}

async function sdkRows(f: Awaited<ReturnType<typeof fixture>>) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  const rows: ClientEvent[] = [];
  try {
    const client = createScopedKortix({ backendUrl: `${server.url.origin}/v1`, getToken: async () => token });
    for await (const event of client.workspace(project.project_id).events.tail({ after: f.after, subject: f.subject, types: ['fixture.tail.*'], sources: ['fixture'], signal: controller.signal })) {
      rows.push(event);
      if (rows.length === f.expected.length) break;
    }
  } finally { clearTimeout(timer); controller.abort(); }
  return rows;
}

test('the replay fixture waits for an older transaction before starting its delivery deadline', async () => {
  let release = () => {};
  let started = () => {};
  const ready = new Promise<void>(resolve => { started = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const transaction = withDbTransaction(async () => {
    await db.execute(sql`select pg_current_xact_id()`);
    started();
    await held;
  });
  await ready;
  let committed = false;
  const timer = setTimeout(() => { release(); }, 250);
  void transaction.then(() => { committed = true; });
  try {
    const f = await fixture(601);
    expect(committed).toBe(true);
    expect((await listEvents(project.project_id, { after: f.after, limit: 500, subject: f.subject, audiences: 'all' })).length).toBe(500);
    const rows = await sdkRows(f);
    expect(rows.map(row => ({ id: row.id, cursor: row.cursor }))).toEqual(f.expected);
  } finally { clearTimeout(timer); release(); await transaction; }
});

for (const [label, hidden, mixed] of [['hidden page', 200, false], ['mixed page', 199, true], ['multiple hidden pages', 601, false], ['all visible', 0, false]] as const) {
  test(`authenticated SDK reads exact authorized order past ${label}`, async () => {
    const f = await fixture(hidden, mixed);
    const rows = await sdkRows(f);
    expect(rows.map(row => ({ id: row.id, cursor: row.cursor }))).toEqual(f.expected);
    expect(JSON.stringify(rows)).not.toContain('"private"');
    expect(rows.every(row => !('audience' in row))).toBe(true);
  });
}

test.each([['hidden page', 200, false], ['mixed page', 199, true], ['multiple hidden pages', 601, false], ['all visible', 0, false]] as const)('authenticated CLI tail advances past %s and Ctrl+C stops it', async (_label, hidden, mixed) => {
  const f = await fixture(hidden, mixed);
  const child = Bun.spawn(['bun', 'run', join(root, 'apps/cli/src/index.ts'), 'events', 'tail', '--after', f.after, '--subject', f.subject, '--type', 'fixture.tail.*', '--source', 'fixture', '--json'], {
    cwd: home,
    env: { ...process.env, KORTIX_TOKEN: token, KORTIX_API_URL: server.url.origin, KORTIX_DEFAULT_API_BASE: server.url.origin, KORTIX_PROJECT_ID: project.project_id, KORTIX_SESSION_ID: '', KORTIX_CONFIG_FILE: join(home, 'config.json'), KORTIX_DISABLE_SANDBOX_ENV_FILE: '1', KORTIX_BOOT_CONFIG_ROOT: home, KORTIX_SUPERVISED: '' },
    stdout: 'pipe', stderr: 'pipe',
  });
  const timer = setTimeout(() => child.kill('SIGINT'), 3000);
  let text = '';
  try {
    for await (const chunk of child.stdout) {
      text += new TextDecoder().decode(chunk);
      if (text.trim().split('\n').length >= f.expected.length) { child.kill('SIGINT'); break; }
    }
    await child.exited;
  } finally { clearTimeout(timer); child.kill(); }
  const stderr = await new Response(child.stderr).text();
  expect(stderr).not.toContain('HTTP 4');
  const rows: ClientEvent[] = text.trim() ? text.trim().split('\n').map(line => JSON.parse(line)) : [];
  expect(rows.map(row => ({ id: row.id, cursor: row.cursor }))).toEqual(f.expected);
  expect(JSON.stringify(rows)).not.toContain('"private"');
  expect(child.exitCode).toBe(0);
});

test('from-now excludes old rows and delivers a new event after the connection opens', async () => {
  await appendEvent(project.project_id, { type: 'fixture.live.old', source: 'fixture' });
  const controller = new AbortController();
  const requests: string[] = [];
  const client = createScopedKortix({ backendUrl: `${server.url.origin}/v1`, getToken: async () => token, fetch: async (input, init) => {
    const request = new Request(input, init);
    const response = await fetch(request);
    requests.push(new URL(request.url).pathname);
    if (request.url.includes('/stream')) {
      await appendEvent(project.project_id, { type: 'fixture.live.new', source: 'fixture', subject: 'from-now' });
    }
    return response;
  } });
  const tail = client.workspace(project.project_id).events.tail({ types: ['fixture.live.*'], signal: controller.signal });
  const timer = setTimeout(() => controller.abort(), 6500);
  try {
    const received = await tail.next();
    expect(received.value?.type).toBe('fixture.live.new');
    expect(requests.map(path => path.endsWith('/stream'))).toEqual([false, true]);
  } finally { clearTimeout(timer); controller.abort(); await tail.return(undefined); }
});

test('a late commit is delivered before the later transaction and nothing is duplicated on reconnect', async () => {
  const anchor = await appendEvent(project.project_id, { type: 'fixture.live.anchor', source: 'fixture' });
  if (!anchor.event) throw new Error('Missing anchor');
  let release = () => {};
  let started = () => {};
  const ready = new Promise<void>(resolve => { started = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const slow = withDbTransaction(async () => {
    const row = await appendEvent(project.project_id, { type: 'fixture.live.slow', source: 'fixture' });
    started();
    await held;
    return row;
  });
  await ready;
  const fast = await appendEvent(project.project_id, { type: 'fixture.live.fast', source: 'fixture' });
  const client = createScopedKortix({ backendUrl: `${server.url.origin}/v1`, getToken: async () => token });
  const controller = new AbortController();
  const tail = client.workspace(project.project_id).events.tail({ after: anchor.event.cursor, types: ['fixture.live.*'], signal: controller.signal });
  const first = tail.next();
  release();
  const slowRow = await slow;
  const timer = setTimeout(() => controller.abort(), 6500);
  try {
    const one = (await first).value;
    const two = (await tail.next()).value;
    expect([one?.id, two?.id]).toEqual([slowRow.id, fast.id]);
    await tail.return(undefined);
    const third = await appendEvent(project.project_id, { type: 'fixture.live.resumed', source: 'fixture' });
    const resumed = client.workspace(project.project_id).events.tail({ after: two?.cursor, types: ['fixture.live.*'], signal: controller.signal });
    try { expect((await resumed.next()).value?.id).toBe(third.id); }
    finally { await resumed.return(undefined); }
  } finally { clearTimeout(timer); controller.abort(); await tail.return(undefined); release(); }
});

test('an unauthorized caller is refused before any event frame', async () => {
  const response = await fetch(`${server.url.origin}/v1/workspaces/${project.project_id}/events/stream`);
  expect(response.status).toBe(401);
  expect(await response.text()).not.toContain('data:');
});

test.each(['active', 'revoked', 'expired', 'removed member'] as const)('a trusted held-call tail preserves its adapter checks when %s', async state => {
  const heldUser = crypto.randomUUID();
  await db.execute(sql`insert into auth.users (id, email) values (${heldUser}::uuid, ${`${heldUser}@example.test`})`);
  await insertIntoView(db, accountMembers, { accountId: project.account_id, userId: heldUser, accountRole: 'owner' });
  const sessionId = await seedSession(project, heldUser);
  const heldToken = await createAccountToken({ accountId: project.account_id, userId: heldUser, projectId: project.project_id, sessionId, name: 'held-tail-fixture' });
  await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId, accountId: project.account_id, projectId: project.project_id, status: 'stopped' });
  const f = await fixture(200);
  const controller = new AbortController();
  const caller = { tokenId: heldToken.tokenId, sessionId };
  // Public client -> trusted connector adapter -> assembled authenticated route -> PostgreSQL.
  const client = createScopedKortix({ backendUrl: `${server.url.origin}/v1`, getToken: async () => heldToken.secretKey, fetch: (input, init) => runInProcess(new Request(input, init), caller) });
  const iterator = client.workspace(project.project_id).events.tail({ after: f.after, subject: f.subject, signal: controller.signal, intervalMs: 1 });
  const timer = setTimeout(() => controller.abort(), 6500);
  try {
    expect((await validateAccountTokenById(heldToken.tokenId)).isValid).toBe(false);
    expect((await validateAccountTokenByIdForHeldRun(heldToken.tokenId)).isValid).toBe(true);
    const path = `${server.url.origin}/v1/workspaces/${project.project_id}/events`;
    // The same stopped session is not a trusted caller when presented over HTTP.
    const ordinary = await fetch(path, { headers: { authorization: `Bearer ${heldToken.secretKey}`, 'x-kortix-held-call': 'true' } });
    expect(ordinary.status).toBe(401);
    expect((await runInProcess(new Request(path), caller)).status).toBe(200);
    for (const expected of f.expected) expect((await iterator.next()).value?.id).toBe(expected.id);
    if (state === 'revoked') await db.update(accountTokens).set({ status: 'revoked', revokedAt: new Date() }).where(eq(accountTokens.tokenId, heldToken.tokenId));
    if (state === 'expired') await db.update(accountTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(accountTokens.tokenId, heldToken.tokenId));
    if (state === 'removed member') {
      await deleteFromView(db, accountMembers, eq(accountMembers.userId, heldUser));
      invalidateIamCacheForUser(heldUser);
    }
    const next = iterator.next();
    const refused = state === 'active' ? null : expect(next).rejects.toMatchObject({ status: state === 'removed member' ? 403 : 401 });
    const marker = await appendEvent(project.project_id, { type: 'fixture.live.held-call', source: 'fixture', subject: f.subject });
    if (state === 'active') expect((await next).value?.id).toBe(marker.id);
    else await refused;
  } finally {
    clearTimeout(timer); controller.abort(); await iterator.return(undefined);
    await db.execute(sql`delete from kortix.account_tokens where token_id = ${heldToken.tokenId}::uuid`);
    await db.delete(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId));
    await db.delete(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    await deleteFromView(db, accountMembers, eq(accountMembers.userId, heldUser));
    await db.execute(sql`delete from auth.users where id = ${heldUser}::uuid`);
    invalidateIamCacheForUser(heldUser);
  }
});

test('a revoked token cannot keep an already-open tail reading new public events', async () => {
  const controller = new AbortController();
  const f = await fixture(0);
  const client = createScopedKortix({ backendUrl: `${server.url.origin}/v1`, getToken: async () => token });
  const iterator = client.workspace(project.project_id).events.tail({ after: f.after, subject: f.subject, signal: controller.signal, intervalMs: 1 });
  const timer = setTimeout(() => controller.abort(), 6500);
  try {
    for (const expected of f.expected) expect((await iterator.next()).value?.id).toBe(expected.id);
    const next = iterator.next();
    await db.update(accountTokens).set({ status: 'revoked', revokedAt: new Date() }).where(eq(accountTokens.tokenId, tokenId));
    await appendEvent(project.project_id, { type: 'fixture.live.after-revoke', source: 'fixture', subject: f.subject });
    await expect(next).rejects.toMatchObject({ status: 401 });
  } finally {
    clearTimeout(timer); controller.abort(); await iterator.return(undefined);
    await db.update(accountTokens).set({ status: 'active', revokedAt: null }).where(eq(accountTokens.tokenId, tokenId));
  }
});

test.each(['active', 'expired', 'rotated', 'disabled', 'bearer withdrawn', 'deleted'] as const)('a direct service-account tail rechecks a credential that is %s', async state => {
  const service = await createServiceAccount({ accountId: project.account_id, name: `tail-${crypto.randomUUID()}`, createdBy: userId });
  const assignments = await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
    select ${project.account_id}, 'service_account', ${service.serviceAccountId}, role_id, 'project', ${project.project_id}::uuid, 'system'
    from kortix.roles where account_id is null and key = 'member' and scope_type = 'project'
    returning assignment_id`);
  expect(assignments).toHaveLength(1);
  const controller = new AbortController();
  const f = await fixture(0);
  const client = createScopedKortix({ backendUrl: `${server.url.origin}/v1`, getToken: async () => service.secret });
  const iterator = client.workspace(project.project_id).events.tail({ after: f.after, subject: f.subject, signal: controller.signal, intervalMs: 1 });
  const timer = setTimeout(() => controller.abort(), 6500);
  try {
    for (const expected of f.expected) expect((await iterator.next()).value?.id).toBe(expected.id);
    const where = eq(serviceAccounts.serviceAccountId, service.serviceAccountId);
    if (state === 'expired') await db.update(serviceAccounts).set({ expiresAt: new Date(Date.now() - 1000) }).where(where);
    if (state === 'rotated') await db.update(serviceAccounts).set({ secretHash: hashSecretKey(`kortix_sa_${crypto.randomUUID()}`) }).where(where);
    if (state === 'disabled') await db.update(serviceAccounts).set({ status: 'disabled' }).where(where);
    if (state === 'bearer withdrawn') await db.update(serviceAccounts).set({ bearerIssued: false }).where(where);
    if (state === 'deleted') await db.delete(serviceAccounts).where(where);
    // Attach the rejection check before appending: rotation may close the idle stream immediately.
    const next = iterator.next();
    const refused = state === 'active' ? null : expect(next).rejects.toMatchObject({ status: 401 });
    const marker = await appendEvent(project.project_id, { type: 'fixture.live.service-change', source: 'fixture', subject: f.subject });
    if (state === 'active') expect((await next).value?.id).toBe(marker.id);
    else await refused;
    // Check the open tail first so a fresh request cannot refresh an authentication cache for it.
    const response = await fetch(`${server.url.origin}/v1/workspaces/${project.project_id}/events`, { headers: { authorization: `Bearer ${service.secret}` } });
    expect(response.status).toBe(state === 'active' ? 200 : 401);
  } finally {
    clearTimeout(timer); controller.abort(); await iterator.return(undefined);
    await db.delete(roleAssignments).where(eq(roleAssignments.principalId, service.serviceAccountId));
    await db.delete(serviceAccounts).where(eq(serviceAccounts.serviceAccountId, service.serviceAccountId));
    invalidateIamCacheForUser(service.serviceAccountId);
  }
});

test.each(['revoked', 'expired', 'inactive client', 'deleted'] as const)('an OAuth tail stops reading when its credential is %s', async state => {
  const clientId = crypto.randomUUID();
  const accessId = crypto.randomUUID();
  const access = `kortix_oat_${crypto.randomUUID().replaceAll('-', '')}`;
  await db.insert(oauthClients).values({ clientId, accountId: project.account_id, name: 'tail-fixture', clientSecretHash: 'synthetic', clientType: 'public', scopes: ['kortix'] });
  await db.insert(oauthAccessTokens).values({ id: accessId, clientId, userId, accountId: project.account_id, tokenHash: hashSecretKey(access), scopes: ['kortix'], expiresAt: new Date(Date.now() + 3600_000) });
  const controller = new AbortController();
  const f = await fixture(0);
  const client = createScopedKortix({ backendUrl: `${server.url.origin}/v1`, getToken: async () => access });
  const iterator = client.workspace(project.project_id).events.tail({ after: f.after, subject: f.subject, signal: controller.signal, intervalMs: 1 });
  const timer = setTimeout(() => controller.abort(), 6500);
  try {
    for (const expected of f.expected) expect((await iterator.next()).value?.id).toBe(expected.id);
    if (state === 'revoked') await db.update(oauthAccessTokens).set({ revokedAt: new Date() }).where(eq(oauthAccessTokens.id, accessId));
    if (state === 'expired') await db.update(oauthAccessTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(oauthAccessTokens.id, accessId));
    if (state === 'inactive client') await db.update(oauthClients).set({ active: false }).where(eq(oauthClients.clientId, clientId));
    if (state === 'deleted') await db.delete(oauthAccessTokens).where(eq(oauthAccessTokens.id, accessId));
    const response = await fetch(`${server.url.origin}/v1/workspaces/${project.project_id}/events`, { headers: { authorization: `Bearer ${access}` } });
    expect(response.status).toBe(401);
    const next = iterator.next();
    await appendEvent(project.project_id, { type: 'fixture.live.after-oauth-change', source: 'fixture', subject: f.subject });
    await expect(next).rejects.toMatchObject({ status: 401 });
  } finally {
    clearTimeout(timer); controller.abort(); await iterator.return(undefined);
    await db.delete(oauthAccessTokens).where(eq(oauthAccessTokens.clientId, clientId));
    await db.delete(oauthClients).where(eq(oauthClients.clientId, clientId));
  }
});

test.each(['signed out', 'banned user', 'deleted user', 'session expired', 'forced logout', 'lifetime policy', 'idle policy', 'JWT expired'] as const)('a browser tail stops reading after %s', async state => {
  const browserUserId = crypto.randomUUID();
  const browser = await browserSession(browserUserId);
  const claims = decodeSupabaseJwtPayload(browser.token);
  if (!claims?.session_id) throw new Error('Missing browser session');
  const authSessionId = claims.session_id;
  // Use an issued-at claim so the real account lifetime policy can evaluate it.
  const payload = { ...claims, iat: Math.floor(Date.now() / 1000) - 120 };
  const body = `${browser.token.split('.')[0]}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
  const access = `${body}.${createHmac('sha256', config.SUPABASE_JWT_SECRET).update(body).digest('base64url')}`;
  await insertIntoView(db, accountMembers, { accountId: project.account_id, userId: browserUserId, accountRole: 'owner' });
  const controller = new AbortController();
  const f = await fixture(0);
  const client = createScopedKortix({ backendUrl: `${server.url.origin}/v1`, getToken: async () => access });
  const iterator = client.workspace(project.project_id).events.tail({ after: f.after, subject: f.subject, signal: controller.signal, intervalMs: 1 });
  const timer = setTimeout(() => controller.abort(), 6500);
  let clock: ReturnType<typeof spyOn<typeof Date, 'now'>> | undefined;
  try {
    for (const expected of f.expected) expect((await iterator.next()).value?.id).toBe(expected.id);
    if (state === 'signed out') await db.execute(sql`delete from auth.sessions where id = ${authSessionId}::uuid`);
    if (state === 'banned user') await db.execute(sql`update auth.users set banned_until = now() + interval '1 hour' where id = ${browserUserId}::uuid`);
    if (state === 'deleted user') await db.execute(sql`update auth.users set deleted_at = now() where id = ${browserUserId}::uuid`);
    if (state === 'session expired') await db.execute(sql`update auth.sessions set not_after = now() - interval '1 second' where id = ${authSessionId}::uuid`);
    if (state === 'forced logout' || state === 'idle policy') {
      await db.insert(accountSessionActivity).values({ accountId: project.account_id, userId: browserUserId, sessionId: authSessionId,
        revokedAt: state === 'forced logout' ? new Date() : null, lastSeenAt: new Date(Date.now() - 120_000) });
    }
    if (state === 'lifetime policy') await updateAccountRows(eq(accountsView.accountId, project.account_id), { sessionMaxLifetimeMinutes: 1 });
    if (state === 'idle policy') await updateAccountRows(eq(accountsView.accountId, project.account_id), { sessionIdleTimeoutMinutes: 1 });
    if (state === 'JWT expired') clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 7200_000);
    const next = iterator.next();
    await appendEvent(project.project_id, { type: 'fixture.live.after-browser-change', source: 'fixture', subject: f.subject });
    await expect(next).rejects.toMatchObject({ status: 401 });
    const response = await fetch(`${server.url.origin}/v1/workspaces/${project.project_id}/events`, { headers: { authorization: `Bearer ${access}` } });
    expect(response.status).toBe(401);
  } finally {
    clock?.mockRestore();
    clearTimeout(timer); controller.abort(); await iterator.return(undefined);
    await updateAccountRows(eq(accountsView.accountId, project.account_id), { sessionMaxLifetimeMinutes: null, sessionIdleTimeoutMinutes: null });
    await db.delete(accountSessionActivity).where(eq(accountSessionActivity.sessionId, authSessionId));
    await deleteFromView(db, accountMembers, eq(accountMembers.userId, browserUserId));
    await browser.dispose();
  }
});

test.each(['live', 'revoked', 'unavailable', 'wrong user', 'expired', 'no expiry', 'database unavailable'] as const)('a browser tail preserves GoTrue fallback when %s', async state => {
  const browserUserId = crypto.randomUUID();
  const browser = await browserSession(browserUserId);
  const claims = decodeSupabaseJwtPayload(browser.token);
  if (!claims) throw new Error('Missing browser claims');
  const { session_id: _sessionId, exp, ...legacy } = claims;
  const payload = state === 'database unavailable' ? claims : state === 'no expiry' ? legacy : { ...legacy, exp };
  const body = `${browser.token.split('.')[0]}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
  const access = `${body}.${createHmac('sha256', config.SUPABASE_JWT_SECRET).update(body).digest('base64url')}`;
  let live = true;
  let checks = 0;
  __setJwtLivenessLoaderForTests(async presented => {
    expect(presented).toBe(access);
    checks++;
    if (!live && state === 'unavailable') throw new Error('Synthetic GoTrue outage');
    if (!live && state === 'wrong user') return { id: crypto.randomUUID(), email: '' };
    return live ? { id: browserUserId, email: `${browserUserId}@example.test` } : null;
  });
  await insertIntoView(db, accountMembers, { accountId: project.account_id, userId: browserUserId, accountRole: 'owner' });
  const controller = new AbortController();
  const f = await fixture(200);
  const client = createScopedKortix({ backendUrl: `${server.url.origin}/v1`, getToken: async () => access });
  const iterator = client.workspace(project.project_id).events.tail({ after: f.after, subject: f.subject, signal: controller.signal, intervalMs: 1 });
  const timer = setTimeout(() => controller.abort(), 6500);
  let clock: ReturnType<typeof spyOn<typeof Date, 'now'>> | undefined;
  try {
    const response = await fetch(`${server.url.origin}/v1/workspaces/${project.project_id}/events`, { headers: { authorization: `Bearer ${access}` } });
    expect(response.status).toBe(200);
    for (const expected of f.expected) expect((await iterator.next()).value?.id).toBe(expected.id);
    const before = checks;
    if (state === 'revoked' || state === 'unavailable' || state === 'wrong user') live = false;
    if (state === 'expired') clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 7200_000);
    if (state === 'database unavailable') __setSessionLivenessLoaderForTests(async () => { throw new Error('Synthetic session lookup failure'); });
    const next = iterator.next();
    const marker = await appendEvent(project.project_id, { type: 'fixture.live.legacy-browser', source: 'fixture', subject: f.subject });
    if (state === 'live' || state === 'no expiry' || state === 'database unavailable') {
      expect((await next).value?.id).toBe(marker.id);
      expect(checks).toBeGreaterThan(before);
    } else {
      await expect(next).rejects.toMatchObject({ status: 401 });
    }
  } finally {
    clock?.mockRestore();
    clearTimeout(timer); controller.abort(); await iterator.return(undefined);
    __setJwtLivenessLoaderForTests(null);
    __setSessionLivenessLoaderForTests(null);
    await deleteFromView(db, accountMembers, eq(accountMembers.userId, browserUserId));
    await browser.dispose();
  }
});

test('a browser tail keeps allowed session-policy activity current', async () => {
  const browserUserId = crypto.randomUUID();
  const browser = await browserSession(browserUserId);
  const authSessionId = decodeSupabaseJwtPayload(browser.token)?.session_id;
  if (!authSessionId) throw new Error('Missing browser session');
  await insertIntoView(db, accountMembers, { accountId: project.account_id, userId: browserUserId, accountRole: 'owner' });
  const controller = new AbortController();
  const f = await fixture(0);
  const client = createScopedKortix({ backendUrl: `${server.url.origin}/v1`, getToken: async () => browser.token });
  const iterator = client.workspace(project.project_id).events.tail({ after: f.after, subject: f.subject, signal: controller.signal, intervalMs: 1 });
  const timer = setTimeout(() => controller.abort(), 6500);
  const stale = new Date(Date.now() - 90_000);
  try {
    for (const expected of f.expected) expect((await iterator.next()).value?.id).toBe(expected.id);
    await updateAccountRows(eq(accountsView.accountId, project.account_id), { sessionIdleTimeoutMinutes: 5 });
    await db.insert(accountSessionActivity).values({ accountId: project.account_id, userId: browserUserId, sessionId: authSessionId, lastSeenAt: stale });
    const next = iterator.next();
    const marker = await appendEvent(project.project_id, { type: 'fixture.live.active-browser', source: 'fixture', subject: f.subject });
    expect((await next).value?.id).toBe(marker.id);
    const [activity] = await db.select().from(accountSessionActivity).where(eq(accountSessionActivity.sessionId, authSessionId));
    expect(activity?.lastSeenAt.getTime()).toBeGreaterThan(stale.getTime());
  } finally {
    clearTimeout(timer); controller.abort(); await iterator.return(undefined);
    await updateAccountRows(eq(accountsView.accountId, project.account_id), { sessionIdleTimeoutMinutes: null });
    await db.delete(accountSessionActivity).where(eq(accountSessionActivity.sessionId, authSessionId));
    await deleteFromView(db, accountMembers, eq(accountMembers.userId, browserUserId));
    await browser.dispose();
  }
});

test('a removed workspace member cannot keep an already-open stream reading new events', async () => {
  const response = await fetch(`${server.url.origin}/v1/workspaces/${project.project_id}/events/stream`, { headers: { authorization: `Bearer ${token}` } });
  expect(response.status).toBe(200);
  if (!response.body) throw new Error('Missing stream');
  const reader = response.body.getReader();
  await reader.read();
  try {
    await deleteFromView(db, accountMembers, eq(accountMembers.userId, userId));
    invalidateIamCacheForUser(userId);
    await appendEvent(project.project_id, { type: 'fixture.live.after-removal', source: 'fixture' });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const next = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error('Revoked stream did not close')), 6500); }),
      ]);
      expect(next).toEqual({ done: true, value: undefined });
    } finally { clearTimeout(deadline); }
  } finally {
    await reader.cancel();
    await insertIntoView(db, accountMembers, { accountId: project.account_id, userId, accountRole: 'owner' });
    invalidateIamCacheForUser(userId);
  }
});

test('CLI tail without --after starts now, retains filters and exits cleanly on Ctrl+C', async () => {
  const subject = crypto.randomUUID();
  const input = { type: 'fixture.now.marker', source: 'fixture', subject };
  const old = await appendEvent(project.project_id, input);
  let markerId: string | undefined;
  const target = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, fetch: async request => {
    const response = await app.fetch(request);
    if (new URL(request.url).pathname.endsWith('/stream') && response.ok) {
      markerId = (await appendEvent(project.project_id, input)).id;
    }
    return response;
  } });
  const child = Bun.spawn(['bun', 'run', join(root, 'apps/cli/src/index.ts'), 'events', 'tail', '--subject', subject, '--type', 'fixture.now.*', '--source', 'fixture', '--json'], {
    cwd: home,
    env: { ...process.env, KORTIX_TOKEN: token, KORTIX_API_URL: target.url.origin, KORTIX_DEFAULT_API_BASE: target.url.origin, KORTIX_PROJECT_ID: project.project_id, KORTIX_SESSION_ID: '', KORTIX_CONFIG_FILE: join(home, 'config.json'), KORTIX_DISABLE_SANDBOX_ENV_FILE: '1', KORTIX_BOOT_CONFIG_ROOT: home, KORTIX_SUPERVISED: '' },
    stdout: 'pipe', stderr: 'pipe',
  });
  const timer = setTimeout(() => child.kill('SIGINT'), 6500);
  let text = '';
  try {
    for await (const chunk of child.stdout) {
      text += new TextDecoder().decode(chunk);
      if (text.includes('\n')) { child.kill('SIGINT'); break; }
    }
    await child.exited;
    const rows: ClientEvent[] = text.trim() ? text.trim().split('\n').map(line => JSON.parse(line)) : [];
    if (!markerId) throw new Error('The CLI never opened the tail');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(markerId);
    expect(rows.some(row => row.id === old.id)).toBe(false);
    expect(child.exitCode).toBe(0);
  } finally { clearTimeout(timer); child.kill(); target.stop(true); }
});
