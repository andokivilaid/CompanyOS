/**
 * Integration test (real Postgres, real routes and auth, Platinum stubbed at
 * `fetch`): a session's Workspace Volume as files, without its box
 * (`/v1/projects/:p/sessions/:s/workspace-volume`).
 *
 * - The view names the volume, its mount and the box state.
 * - Reads go to the session's own volume, whatever the box does.
 * - A write goes to the volume only while no box runs and Platinum counts no
 *   live mount; a stopped box's volume only in `drive` sync mode. Otherwise
 *   409 `workspace_volume_mounted`, and Platinum gets no write.
 * - Paths stay inside /workspace; a write that lost a race answers 409.
 * - Reads need session visibility; writes also need project.session.start.
 *   Another session's credential reads only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';

const { eq, sql } = await import('drizzle-orm');
const { accountMembers, iamRoleActions, iamRoles, projectMembers, projectSessions, serviceAccounts, sessionSandboxes } = await import('@kortix/db');
const { config } = await import('../config');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { insertIntoView } = await import('./helpers/compat-views');
const { seedProject, seedSession } = await import('./helpers/integration-fixtures');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { mintPreviewSession, verifyPreviewSession } = await import('../sandbox-proxy/preview-session');
const { handlePreviewOriginRequest } = await import('../sandbox-proxy/preview-origin');
const { setFreshenWaitForTests } = await import('../projects/lib/workspace-volume-files');
const { logger } = await import('../lib/logger');
const { __resetPlatinumSandboxOriginsForTests } = await import('../shared/platinum');

const OWNER = crypto.randomUUID();
const STRANGER = crypto.randomUUID();
const PT = 'https://api.platinum.test';
const US = 'https://us-east.api.platinum.test';

const original = {
  PLATINUM_API_URL: config.PLATINUM_API_URL,
  PLATINUM_API_KEY: config.PLATINUM_API_KEY,
  ALLOWED_SANDBOX_PROVIDERS: config.ALLOWED_SANDBOX_PROVIDERS,
};
const realFetch = globalThis.fetch;
let calls: Array<{ method: string; origin: string; path: string; query: string; headers: Headers; body: string }> = [];
/** Platinum's volume record: its sync mode and live mounts. */
let volumeInfo: { sync_mode: string; live_mounts: number } = { sync_mode: 'drive', live_mounts: 0 };
/** Platinum's mounts of the volume and its newest commits, box (`side`) commits included. */
let mounts: Array<Record<string, unknown>> = [];
let commits: Array<Record<string, unknown>> = [];
/** What Platinum's diff from the head answers. */
let diffChanges: Array<Record<string, unknown>> = [];
let answer: (path: string, method: string, query: URLSearchParams) => Response | Promise<Response> | undefined = () => undefined;
let project: Awaited<ReturnType<typeof seedProject>>;
let ownerSecret = '';
let strangerSecret = '';
const minted: string[] = [];

const writes = () => calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`);

async function volumeSession(record = true, userId = OWNER): Promise<string> {
  const sessionId = await seedSession(project, userId);
  if (record) {
    await db
      .update(projectSessions)
      .set({ metadata: { workspace_volume: { name: `kws-${sessionId}`, location: null } } })
      .where(eq(projectSessions.sessionId, sessionId));
  }
  return sessionId;
}

async function box(sessionId: string, status: 'provisioning' | 'active' | 'stopped' | 'error' | 'archived', metadata: Record<string, unknown> = {}) {
  await db.insert(sessionSandboxes).values({
    sandboxId: sessionId,
    sessionId,
    accountId: project.account_id,
    projectId: project.project_id,
    provider: 'platinum',
    status,
    externalId: `sbx_${sessionId.slice(0, 8)}`,
    metadata,
  });
}

function call(secret: string, sessionId: string, rest: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${secret}`);
  return app.request(`/v1/projects/${project.project_id}/sessions/${sessionId}/workspace-volume${rest}`, { ...init, headers });
}
const put = (secret: string, sessionId: string, path: string, body: string, headers: Record<string, string> = {}) =>
  call(secret, sessionId, `/files/content?${new URLSearchParams({ path })}`, { method: 'PUT', body, headers: { 'content-type': 'text/plain', ...headers } });
const post = (secret: string, sessionId: string, rest: string, body: unknown) =>
  call(secret, sessionId, rest, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

beforeAll(async () => {
  // A test that waits for a stopping box sets its own wait.
  setFreshenWaitForTests(0);
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only session-workspace-volume');
  config.PLATINUM_API_URL = PT;
  config.PLATINUM_API_KEY = 'pt_synthetic_workspace_volume_files';
  config.ALLOWED_SANDBOX_PROVIDERS = ['platinum'];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin === 'https://box.synthetic.test') {
      const method = init?.method ?? 'GET';
      calls.push({ method, origin: url.origin, path: url.pathname, query: url.search, headers: new Headers(init?.headers), body: '' });
      if (url.pathname === '/kortix/health') return Response.json({ capabilities: ['file.import'] });
      if (url.pathname === '/file/import') return Response.json({ path: '/workspace/uploads/.kortix-inbox/synthetic/1-note.txt', size: 4, sha256: 'a'.repeat(64) });
      if (url.pathname === '/file/upload') return Response.json([{ path: '/workspace/uploads/.kortix-inbox/synthetic/.temporary', size: 4 }]);
      return Response.json({ ok: true });
    }
    if (url.origin !== PT && url.origin !== US) return realFetch(input, init);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : typeof init?.body === 'string' ? init.body : '';
    calls.push({ method, origin: url.origin, path: url.pathname, query: url.search, headers: new Headers(init?.headers), body });
    const custom = answer(url.pathname, method, url.searchParams);
    if (custom) return custom;
    if (url.pathname.endsWith('/expose')) return Response.json({ port: 8000, url: 'https://box.synthetic.test', token: 'synthetic-preview' });
    if (url.pathname.startsWith('/v1/sandboxes/')) return Response.json({ metadata: {} });
    if (method === 'GET' && /^\/v1\/volumes\/[^/]+$/.test(url.pathname)) return Response.json({ name: url.pathname.split('/').pop(), type: 'block', region: 'eu-west', ...volumeInfo });
    if (method === 'GET' && url.pathname.endsWith('/health')) return Response.json({ status: 'ok' });
    if (method === 'GET' && url.pathname.endsWith('/mounts')) return Response.json({ mounts });
    if (method === 'GET' && url.pathname.endsWith('/commits')) return Response.json({ commits });
    if (method === 'GET' && url.pathname.endsWith('/diff')) return Response.json({ changes: diffChanges, next_cursor: null });
    if (method === 'PUT') return Response.json({ path: url.searchParams.get('path'), size: body.length, version: 'v2' });
    // A commit takes a few hundred milliseconds on Platinum (measured 345-461 ms).
    if (method === 'POST' && url.pathname.endsWith('/commit')) return new Promise<Response>((resolve) => setTimeout(() => resolve(Response.json({ commit_id: 'vc_commit' })), 300));
    return Response.json({});
  }) as typeof fetch;

  await db.execute(sql`alter table kortix.account_tokens add column if not exists agent_grant jsonb`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists session_id text`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists service_account_id uuid`);
  project = await seedProject('session-workspace-volume');
  await insertIntoView(db, accountMembers, [{ userId: OWNER, accountId: project.account_id, accountRole: 'owner', isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId: project.account_id, projectId: project.project_id, userId: OWNER, projectRole: 'manager' }]);
  const owner = await createAccountToken({ accountId: project.account_id, userId: OWNER, name: 'workspace-volume-files-owner' });
  minted.push(owner.tokenId);
  ownerSecret = owner.secretKey;
  // A person of another account: no member of this project.
  const strangerProject = await seedProject('session-workspace-volume-stranger');
  await insertIntoView(db, accountMembers, [{ userId: STRANGER, accountId: strangerProject.account_id, accountRole: 'owner', isSuperAdmin: false }]);
  const stranger = await createAccountToken({ accountId: strangerProject.account_id, userId: STRANGER, name: 'workspace-volume-files-stranger' });
  minted.push(stranger.tokenId);
  strangerSecret = stranger.secretKey;
});

beforeEach(() => {
  calls = [];
  volumeInfo = { sync_mode: 'drive', live_mounts: 0 };
  mounts = [];
  commits = [];
  diffChanges = [];
  answer = () => undefined;
  __resetPlatinumSandboxOriginsForTests();
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  Object.assign(config, original);
  for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
});

describe('session workspace volume', () => {
  test('workspace write actions: custom keys keep reads but need session.start for every volume mutation', async () => {
    const s = await volumeSession();
    const key = await createAccountToken({ accountId: project.account_id, userId: OWNER, projectId: project.project_id, name: 'synthetic-unrelated-write', scopes: { permissions: ['project.session.read', 'project.file.write'] } });
    minted.push(key.tokenId);
    expect((await call(key.secretKey, s, '')).status).toBe(200);
    expect((await call(key.secretKey, s, '/files')).status).toBe(200);
    expect((await call(key.secretKey, s, '/files/content?path=a.txt')).status).toBe(200);
    calls = [];
    for (const response of [
      await put(key.secretKey, s, '/workspace/a.txt', 'x'),
      await post(key.secretKey, s, '/files/mkdir', { path: '/workspace/empty' }),
      await post(key.secretKey, s, '/files/move', { from: '/workspace/a.txt', to: '/workspace/b.txt' }),
      await call(key.secretKey, s, '/files?path=/workspace/a.txt', { method: 'DELETE' }),
    ]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'key_scope_insufficient' });
    }
    expect(calls).toEqual([]);
    expect((await put(ownerSecret, s, '/workspace/a.txt', 'full')).status).toBe(200);
    const writer = await createAccountToken({ accountId: project.account_id, userId: OWNER, projectId: project.project_id, name: 'synthetic-session-writer', scopes: { permissions: ['project.session.start'] } });
    minted.push(writer.tokenId);
    expect((await put(writer.secretKey, s, '/workspace/a.txt', 'scoped')).status).toBe(200);
  });

  test('workspace write actions: the HTTP proxy and preview cookie keep the key scope, while full keys write', async () => {
    const s = await volumeSession();
    await box(s, 'active');
    const external = `sbx_${s.slice(0, 8)}`;
    const key = await createAccountToken({ accountId: project.account_id, userId: OWNER, projectId: project.project_id, name: 'synthetic-proxy-write', scopes: { permissions: ['project.session.read', 'project.file.write'] } });
    minted.push(key.tokenId);
    const proxy = (secret: string, method: string, path = '/file/mkdir') => app.request(`/v1/p/${external}/8000${path}`, { method, headers: { Authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify({ path: '/workspace/new' }) }) });
    calls = [];
    for (const [method, path] of [['POST', '/file/mkdir'], ['POST', '/file/upload'], ['POST', '/file/append'], ['POST', '/file/rename'], ['POST', '/file/import'], ['DELETE', '/file'], ['POST', '/%66ile/mkdir'], ['POST', '/proxy/8000/file/mkdir']]) {
      const denied = await proxy(key.secretKey, method, path);
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ code: 'key_scope_insufficient' });
    }
    expect(calls).toEqual([]);
    expect((await proxy(key.secretKey, 'GET', '/file')).status).toBe(200);
    expect((await proxy(key.secretKey, 'POST', '/proxy/3000/file/mkdir')).status).toBe(200);
    expect((await proxy(ownerSecret, 'POST')).status).toBe(200);
    expect(calls.some((c) => c.origin === 'https://box.synthetic.test' && c.method === 'POST')).toBe(true);
    const url = new URL(`http://p8000-${external.replaceAll('_', '-')}.localhost/file`);
    const first = await handlePreviewOriginRequest(new Request(url, { headers: { Authorization: `Bearer ${key.secretKey}` } }), url);
    expect(first?.status).toBe(200);
    const cookie = first?.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') ?? '';
    expect(cookie).not.toBe('');
    url.pathname = '/file/mkdir';
    calls = [];
    const refused = await handlePreviewOriginRequest(new Request(url, { method: 'POST', headers: { Cookie: cookie, Origin: url.origin, 'content-type': 'application/json' }, body: JSON.stringify({ path: '/workspace/new' }) }), url);
    expect(refused?.status).toBe(403);
    expect(calls).toEqual([]);
    const full = await handlePreviewOriginRequest(new Request(url, { method: 'POST', headers: { Authorization: `Bearer ${ownerSecret}`, Origin: url.origin, 'content-type': 'application/json' }, body: JSON.stringify({ path: '/workspace/new' }) }), url);
    expect(full?.status).toBe(200);
    expect(calls.some((c) => c.origin === 'https://box.synthetic.test' && c.method === 'POST')).toBe(true);
    // A cookie keeps a reference to the key, not its former permissions or status.
    const fullCookie = full?.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') ?? '';
    calls = [];
    const saved = await handlePreviewOriginRequest(new Request(url, { method: 'POST', headers: { Cookie: fullCookie, Origin: url.origin }, body: '{}' }), url);
    expect(saved?.status).toBe(200);
    await db.execute(sql`update kortix.account_tokens set scopes = '{"permissions":["project.session.read","project.file.write"]}'::jsonb where token_id = ${minted[0]}`);
    try {
      calls = [];
      const narrowed = await handlePreviewOriginRequest(new Request(url, { method: 'POST', headers: { Cookie: fullCookie, Origin: url.origin }, body: '{}' }), url);
      expect(narrowed?.status).toBe(403);
      expect(calls).toEqual([]);
    } finally {
      await db.execute(sql`update kortix.account_tokens set scopes = null where token_id = ${minted[0]}`);
    }
    await db.execute(sql`update kortix.account_tokens set status = 'revoked' where token_id = ${key.tokenId}`);
    calls = [];
    const revoked = await handlePreviewOriginRequest(new Request(url, { method: 'POST', headers: { Cookie: cookie, Origin: url.origin }, body: '{}' }), url);
    expect(revoked?.status).toBe(403);
    expect(calls).toEqual([]);
    // Old cookies carry no credential reference: reads remain valid, writes fail closed.
    const target = { sandboxLabel: external.replaceAll('_', '-'), port: 8000 };
    const encoded = first?.headers.getSetCookie()[0]?.split(';')[0]?.split('=')[1];
    const session = verifyPreviewSession(encoded, target);
    if (!session || session.kind !== 'principal') throw new Error('Expected the signed preview session');
    const { credential: _credential, exp: _exp, iat: _iat, ...legacy } = session;
    const legacyCookie = `__kortix_preview=${mintPreviewSession(legacy, 60)}`;
    const old = await handlePreviewOriginRequest(new Request(url, { method: 'POST', headers: { Cookie: legacyCookie, Origin: url.origin }, body: '{}' }), url);
    expect(old?.status).toBe(403);
    expect(calls).toEqual([]);
  });

  test('workspace write actions: session credentials read sibling boxes but write only their own through either proxy door', async () => {
    const own = await volumeSession();
    const sibling = await volumeSession();
    for (const sessionId of [own, sibling]) {
      await db.update(projectSessions).set({ status: 'running' }).where(eq(projectSessions.sessionId, sessionId));
      await box(sessionId, 'active');
    }
    const key = await createAccountToken({ accountId: project.account_id, userId: OWNER, projectId: project.project_id, sessionId: own, name: 'synthetic-bound-writer' });
    minted.push(key.tokenId);
    const request = (sessionId: string, method: string) => app.request(`/v1/p/sbx_${sessionId.slice(0, 8)}/8000/file`, {
      method, headers: { Authorization: `Bearer ${key.secretKey}`, 'content-type': 'application/json' },
      ...(method === 'GET' ? {} : { body: '{}' }),
    });
    expect((await request(sibling, 'GET')).status).toBe(200);
    calls = [];
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const denied = await request(sibling, method);
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ code: 'session_read_only' });
    }
    expect(calls).toEqual([]);
    expect((await request(own, 'POST')).status).toBe(200);
    const url = new URL(`http://p8000-sbx-${sibling.slice(0, 8)}.localhost/file`);
    const first = await handlePreviewOriginRequest(new Request(url, { headers: { Authorization: `Bearer ${key.secretKey}` } }), url);
    expect(first?.status).toBe(200);
    const cookie = first?.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') ?? '';
    expect(cookie).not.toBe('');
    calls = [];
    const denied = await handlePreviewOriginRequest(new Request(url, { method: 'POST', headers: { Cookie: cookie, Origin: url.origin }, body: '{}' }), url);
    expect(denied?.status).toBe(403);
    expect(await denied?.json()).toMatchObject({ code: 'session_read_only' });
    expect(calls).toEqual([]);
  });

  test('workspace write actions: admitted prompt files are target-bound and external callers cannot claim delivery', async () => {
    const { writeRuntimePromptFile, importRuntimePromptAttachment } = await import('../projects/session-lifecycle/runtime-prompt-file');
    const { forwardToSandbox } = await import('../sandbox-proxy/forward');
    const s = await volumeSession();
    await box(s, 'active');
    const targetPath = '/workspace/uploads/.kortix-inbox/synthetic/1-note.txt';
    await expect(writeRuntimePromptFile({
      externalId: `sbx_${s.slice(0, 8)}`, sessionId: s, userId: OWNER,
      targetPath, filename: 'note.txt', mime: 'text/plain', bytes: new TextEncoder().encode('note'),
    })).resolves.toEqual({ path: targetPath, size: 4 });
    expect(calls.filter((c) => c.origin === 'https://box.synthetic.test').map((c) => c.path)).toEqual(['/file/upload', '/file/rename']);
    const parent = await volumeSession();
    await writeRuntimePromptFile({
      externalId: `sbx_${s.slice(0, 8)}`, sessionId: s, userId: OWNER, boundCredentialSessionId: parent,
      targetPath, filename: 'note.txt', mime: 'text/plain', bytes: new TextEncoder().encode('note'),
    });
    expect(await importRuntimePromptAttachment({ externalId: `sbx_${s.slice(0, 8)}`, sessionId: s, userId: OWNER, commandId: crypto.randomUUID(), attachmentId: crypto.randomUUID(), partIndex: 1 })).toEqual({ path: targetPath, size: 4, sha256: 'a'.repeat(64) });
    calls = [];
    for (const [sandboxAuthored, deliverySession] of [[false, parent], [true, s]] as const) {
      const denied = await forwardToSandbox(`sbx_${s.slice(0, 8)}`, 8000, {
        kind: 'principal', userId: OWNER, callerSessionId: s, boundCredentialSessionId: null, sandboxAuthored,
      }, 'POST', '/file/mkdir', '', new Headers(), new TextEncoder().encode('{}').buffer, '', undefined, undefined, { promptFileDeliverySessionId: deliverySession });
      expect(denied.status).toBe(403);
    }
    expect(calls).toEqual([]);
  });

  test('workspace write actions: a role that sees its own session but cannot start it cannot mutate either path', async () => {
    const userId = crypto.randomUUID();
    await db.insert(serviceAccounts).values({ serviceAccountId: userId, accountId: project.account_id, name: 'Synthetic session reader', secretHash: crypto.randomUUID(), publicPrefix: 'synthetic' });
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: project.account_id, key: `reader-${roleId.slice(0, 8)}`, name: 'Synthetic session reader', scopeType: 'project' });
    await db.insert(iamRoleActions).values(['project.read', 'project.session.read'].map((action) => ({ roleId, action })));
    await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${project.account_id}, 'service_account', ${userId}, ${roleId}, 'project', ${project.project_id})`);
    clearAuthorizeCaches();
    const key = await createAccountToken({ accountId: project.account_id, userId, serviceAccountId: userId, projectId: project.project_id, name: 'synthetic-role-reader' });
    minted.push(key.tokenId);
    const s = await volumeSession(true, userId);
    expect((await call(key.secretKey, s, '/files')).status).toBe(200);
    calls = [];
    expect((await put(key.secretKey, s, '/workspace/a.txt', 'x')).status).toBe(403);
    expect(calls).toEqual([]);
    await box(s, 'active');
    const response = await app.request(`/v1/p/sbx_${s.slice(0, 8)}/8000/file/mkdir`, { method: 'POST', headers: { Authorization: `Bearer ${key.secretKey}`, 'content-type': 'application/json' }, body: '{"path":"/workspace/new"}' });
    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
  });

  test('a session whose box never started: the view names the volume, and every file operation reaches Platinum without a box', async () => {
    const s = await volumeSession();
    const view = await call(ownerSecret, s, '');
    expect(view.status).toBe(200);
    expect(await view.json()).toEqual({ name: `kws-${s}`, region: null, mount: '/workspace', box: 'none', writable: true });

    expect((await put(ownerSecret, s, '/workspace/notes/a.txt', 'hello')).status).toBe(200);
    expect((await post(ownerSecret, s, '/files/mkdir', { path: '/workspace/empty' })).status).toBe(200);
    expect((await post(ownerSecret, s, '/files/move', { from: '/workspace/notes/a.txt', to: 'notes/b.txt' })).status).toBe(200);
    expect((await call(ownerSecret, s, `/files?${new URLSearchParams({ path: '/workspace/empty' })}`, { method: 'DELETE' })).status).toBe(200);
    expect(writes()).toEqual([
      `PUT /v1/volumes/kws-${s}/files/content`,
      `POST /v1/volumes/kws-${s}/files/folder`,
      `POST /v1/volumes/kws-${s}/files/move`,
      `DELETE /v1/volumes/kws-${s}/files`,
    ]);
    const [putCall, mkdirCall, moveCall, deleteCall] = calls.filter((c) => c.method !== 'GET');
    expect([putCall?.query, putCall?.body]).toEqual(['?path=%2Fnotes%2Fa.txt&overwrite=true', 'hello']);
    expect(JSON.parse(mkdirCall?.body ?? '')).toEqual({ path: '/empty' });
    expect(JSON.parse(moveCall?.body ?? '')).toEqual({ src: '/notes/a.txt', dst: '/notes/b.txt', overwrite: false });
    expect(deleteCall?.query).toBe('?path=%2Fempty&recursive=false');
  });

  test('SDK over real HTTP reads fresh bytes in running, stopped and removed sessions', async () => {
    const { createScopedKortix } = await import('@kortix/sdk/server');
    const sdkRequests: string[] = [];
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
      sdkRequests.push(new URL(request.url).pathname);
      return app.fetch(request);
    } });
    const client = createScopedKortix({ backendUrl: `${server.url.origin}/v1`, getToken: async () => ownerSecret });
    const running = await volumeSession();
    const stopped = await volumeSession();
    const removed = await volumeSession();
    await box(running, 'active');
    await box(stopped, 'stopped');
    await box(removed, 'archived', { providerRemovedAt: new Date().toISOString() });
    let mounted = 'running-first';
    let committed = 'stale-before-volume-commit';
    let finalMergePending = false;
    answer = (path, method) => {
      if (path === `/v1/volumes/kws-${removed}/health` && finalMergePending) {
        return Response.json({ status: 'degraded', reason: 'mount_unflushed' });
      }
      if (method === 'POST' && path === `/v1/volumes/kws-${running}/commit`) {
        committed = mounted;
        return Response.json({ commit_id: 'synthetic' });
      }
      if (method === 'GET' && path.endsWith('/files/content')) {
        const bytes = path.includes(running) ? committed : path.includes(stopped) ? 'stopped-bytes' : 'removed-bytes';
        return new Response(bytes);
      }
    };
    try {
      const files = client.session(project.project_id, running).files;
      expect((await files.read('status.txt')).content).toBe('running-first');
      mounted = 'running-edited';
      expect(await (await files.readBlob('status.txt')).text()).toBe('running-edited');
      expect((await client.session(project.project_id, stopped).files.read('status.txt')).content).toBe('stopped-bytes');
      const removedFiles = client.session(project.project_id, removed).files;
      expect((await removedFiles.read('status.txt')).content).toBe('removed-bytes');
      finalMergePending = true;
      for (const read of [() => removedFiles.read('status.txt'), () => removedFiles.findFiles('status'), () => removedFiles.findText('status')]) {
        await expect(read()).rejects.toMatchObject({ status: 409, code: 'workspace_volume_sync_pending' });
      }
      expect(calls.map((request) => `${request.method} ${request.path}`)).toEqual([
        `POST /v1/volumes/kws-${running}/commit`, `GET /v1/volumes/kws-${running}/files/content`,
        `POST /v1/volumes/kws-${running}/commit`, `GET /v1/volumes/kws-${running}/files/content`,
        `GET /v1/volumes/kws-${stopped}/health`, `GET /v1/volumes/kws-${stopped}/files/content`,
        `GET /v1/volumes/kws-${removed}/health`, `GET /v1/volumes/kws-${removed}/files/content`,
        ...Array.from({ length: 3 }, () => `GET /v1/volumes/kws-${removed}/health`),
      ]);
      expect(sdkRequests).toHaveLength(7);
      expect(sdkRequests.every((path) => /\/workspace-volume\/files\/(?:content|find)$/.test(path))).toBe(true);
    } finally { server.stop(true); }
  });

  test('a listing is the box view: /workspace paths, folders first, no lost+found or symlinks; an empty volume lists nothing', async () => {
    const s = await volumeSession();
    answer = (path, method, query) =>
      method === 'GET' && path.endsWith('/files')
        ? query.get('path') === '/'
          ? Response.json({ entries: [
              { path: '/z.txt', type: 'file', size: 3, mtime: 1797260000000 },
              { path: '/lost+found', type: 'dir', size: 0, mtime: 1 },
              { path: '/link', type: 'symlink', size: 0, mtime: 1 },
              { path: '/src', type: 'dir', size: 0, mtime: 2 },
            ] })
          : Response.json({ code: 'path_not_found' }, { status: 404 })
        : undefined;
    const listed = await call(ownerSecret, s, '/files?path=%2Fworkspace');
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ entries: [
      { name: 'src', path: '/workspace/src', type: 'directory', size: 0, mtime: 2 },
      { name: 'z.txt', path: '/workspace/z.txt', type: 'file', size: 3, mtime: 1797260000000 },
    ] });
    // Each listing reads storage: no cached listing outlives a box that saved files on stop.
    await call(ownerSecret, s, '/files?path=%2Fworkspace');
    expect(calls.filter((c) => c.path.endsWith('/files')).length).toBe(2);
    expect((await call(ownerSecret, s, '/files?path=%2Fworkspace%2Fgone')).status).toBe(404);

    answer = (path, method) => (method === 'GET' && path.endsWith('/files') ? Response.json({ code: 'path_not_found' }, { status: 404 }) : undefined);
    const empty = await volumeSession();
    expect(await (await call(ownerSecret, empty, '/files')).json()).toEqual({ entries: [] });
  });

  test('workspace filename and regex search find current volume files without daemon requests', async () => {
    const s = await volumeSession();
    await box(s, 'archived', { providerRemovedAt: new Date().toISOString() });
    answer = (path, method, query) => {
      if (method === 'GET' && path.endsWith('/files')) {
        expect(query.get('recursive')).toBe('true');
        return Response.json({ entries: [
          { path: '/notes', type: 'dir' },
          { path: '/notes/report.txt', type: 'file', size: 12 },
          { path: '/lost+found/report.txt', type: 'file', size: 4 },
        ] });
      }
      if (method === 'GET' && path.endsWith('/files/content')) {
        expect(query.get('path')).toBe('/notes/report.txt');
        return new Response('hello world\n');
      }
    };
    const names = await call(ownerSecret, s, '/files/find?query=report&type=file');
    expect(names.status).toBe(200);
    expect(await names.json()).toEqual(['notes/report.txt']);
    const mixed = await call(ownerSecret, s, '/files/find?query=notes');
    expect(await mixed.json()).toContain('notes/');
    const directories = await call(ownerSecret, s, '/files/find?query=notes&type=directory');
    expect(await directories.json()).toEqual(['notes']);
    const text = await call(ownerSecret, s, '/files/find?pattern=wo.ld');
    expect(text.status).toBe(200);
    expect(await text.json()).toEqual([{
      path: 'notes/report.txt', lines: 'hello world', line_number: 1, absolute_offset: 0,
      submatches: [{ start: 6, end: 11 }],
    }]);
    expect(calls.map((request) => request.path)).toEqual([
      ...Array.from({ length: 4 }, () => [`/v1/volumes/kws-${s}/health`, `/v1/volumes/kws-${s}/files`]).flat(),
      `/v1/volumes/kws-${s}/files/content`,
    ]);
  });

  test('a read streams the bytes as an inert download', async () => {
    const s = await volumeSession();
    await box(s, 'active');
    answer = (path, method) => (method === 'GET' && path.endsWith('/files/content') ? new Response('<script>1</script>', { headers: { 'content-length': '18', etag: '"v1"' } }) : undefined);
    const read = await call(ownerSecret, s, `/files/content?${new URLSearchParams({ path: '/workspace/page.html', download: '1' })}`);
    expect(read.status).toBe(200);
    expect(await read.text()).toBe('<script>1</script>');
    expect(read.headers.get('content-type')).toBe('application/octet-stream');
    expect(read.headers.get('x-content-type-options')).toBe('nosniff');
    expect(read.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''page.html");
    expect(read.headers.get('etag')).toBe('"v1"');
  });

  test('HEAD probes metadata and GET preserves 206 and 416 without a sandbox', async () => {
    const s = await volumeSession();
    await box(s, 'stopped');
    let range = 'bytes=1-2';
    answer = (path, method, query) => {
      if (method !== 'GET' || query.get('path') !== '/clip.mp4') return undefined;
      if (path.endsWith('/files/stat')) return Response.json({ path: '/clip.mp4', type: 'file', size: 5, version: '"v1"' });
      if (path.endsWith('/files/content')) {
        expect(calls.at(-1)?.headers.get('range')).toBe(range);
        return range === 'bytes=1-2'
          ? new Response('bc', { status: 206, headers: { 'content-range': 'bytes 1-2/5', 'content-length': '2', 'accept-ranges': 'bytes', etag: '"v1"' } })
          : new Response(null, { status: 416, headers: { 'content-range': 'bytes */5' } });
      }
    };
    const url = '/files/content?path=%2Fworkspace%2Fclip.mp4';
    const head = await call(ownerSecret, s, url, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('5');
    expect(head.headers.get('etag')).toBe('"v1"');
    expect(await head.text()).toBe('');
    expect(calls.map((request) => request.path)).toEqual([`/v1/volumes/kws-${s}/health`, `/v1/volumes/kws-${s}/files/stat`]);
    const partial = await call(ownerSecret, s, url, { headers: { Range: range } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe('bytes 1-2/5');
    expect(await partial.text()).toBe('bc');
    range = 'bytes=50-';
    const unsatisfiable = await call(ownerSecret, s, url, { headers: { Range: range } });
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get('content-range')).toBe('bytes */5');
    expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `GET /v1/volumes/kws-${s}/health`, `GET /v1/volumes/kws-${s}/files/stat`,
      `GET /v1/volumes/kws-${s}/health`, `GET /v1/volumes/kws-${s}/files/content`,
      `GET /v1/volumes/kws-${s}/health`, `GET /v1/volumes/kws-${s}/files/content`,
    ]);
  });

  test('a box that runs: a read commits its writes first, reads together share one commit, a stopped box is read without one', async () => {
    const s = await volumeSession();
    await box(s, 'active');
    calls = [];
    await Promise.all([call(ownerSecret, s, '/files?path=%2Fworkspace'), call(ownerSecret, s, '/files/content?path=%2Fworkspace%2Fa.txt')]);
    const order = calls.map((c) => `${c.method} ${c.path.replace(`kws-${s}`, 'kws')}`);
    expect(order.filter((l) => l === 'POST /v1/volumes/kws/commit')).toHaveLength(1);
    expect(order.indexOf('POST /v1/volumes/kws/commit')).toBe(0);
    expect(order.slice(1).sort()).toEqual(['GET /v1/volumes/kws/files', 'GET /v1/volumes/kws/files/content'].sort());

    const stopped = await volumeSession();
    await box(stopped, 'stopped');
    calls = [];
    await call(ownerSecret, stopped, '/files?path=%2Fworkspace');
    expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([`GET /v1/volumes/kws-${stopped}/health`, `GET /v1/volumes/kws-${stopped}/files`]);
  });

  test('a removed sandbox leaves its recorded volume readable, with no request to a sandbox or commit', async () => {
    const s = await volumeSession();
    await box(s, 'archived', { providerRemovedAt: '2026-01-01T00:00:00.000Z' });
    expect(await (await call(ownerSecret, s, '')).json()).toMatchObject({ name: `kws-${s}`, mount: '/workspace', box: 'none' });
    answer = (path, method) => method === 'GET' && path.endsWith('/files/content') ? new Response('%PDF-removed-box') : undefined;
    calls = [];
    const read = await call(ownerSecret, s, '/files/content?path=%2Fworkspace%2Freport.pdf');
    expect(read.status).toBe(200);
    expect(await read.text()).toBe('%PDF-removed-box');
    expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([`GET /v1/volumes/kws-${s}/health`, `GET /v1/volumes/kws-${s}/files/content`]);
  });

  test('a regional fork uses its verified copy ID for all reads', async () => {
    const s = await volumeSession();
    const id = 'vol_fork_own';
    const name = `kws-${s}`;
    await db.update(projectSessions).set({ metadata: { workspace_volume: { name, location: 'us-east', copyId: id } } }).where(eq(projectSessions.sessionId, s));
    await box(s, 'active');
    let region = 'us-east';
    answer = (path) => {
      if (path === `/v1/volumes/${id}`) return Response.json({ id, name, region, type: 'block' });
      if (path.endsWith('/files/stat')) return Response.json({ path: '/file', type: 'file', size: 9 });
      if (path.endsWith('/files/content')) return new Response('fork file');
      return undefined;
    };
    expect(await (await call(ownerSecret, s, '')).json()).toMatchObject({ name, region });
    expect((await call(ownerSecret, s, '/files?path=%2Fworkspace')).status).toBe(200);
    expect((await call(ownerSecret, s, '/files/find?query=file')).status).toBe(200);
    expect((await call(ownerSecret, s, '/files/content?path=%2Fworkspace%2Ffile', { method: 'HEAD' })).status).toBe(200);
    expect(await (await call(ownerSecret, s, '/files/content?path=%2Fworkspace%2Ffile')).text()).toBe('fork file');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.origin === US && (c.path === `/v1/volumes/${id}` || c.path.startsWith(`/v1/volumes/${id}/`)))).toBe(true);
    calls = [];
    region = 'eu-west';
    expect((await call(ownerSecret, s, '/files/content?path=%2Fworkspace%2Ffile')).status).toBe(503);
    expect(calls.map((c) => c.path)).toEqual([`/v1/volumes/${id}`]);
  });

  test('a malformed workspace volume record is not a legacy session', async () => {
    const s = await volumeSession();
    for (const workspace_volume of [null, { name: 'another-volume' }, { name: `kws-${s}`, location: 42 }, { name: `kws-${s}`, copyId: '' }]) {
      await db.update(projectSessions).set({ metadata: { workspace_volume } }).where(eq(projectSessions.sessionId, s));
      const response = await call(ownerSecret, s, '');
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: 'workspace_volume_invalid' });
    }
    expect(calls).toEqual([]);
  });

  test.each([202, 503])('a running commit pending with HTTP %i does not read before its command finishes', async (status) => {
    const s = await volumeSession();
    await box(s, 'active');
    let committed = false;
    answer = (path, method) => {
      if (method === 'POST' && path.endsWith('/commit')) {
        const body = JSON.parse(calls.at(-1)?.body ?? '{}');
        if (!body.command_ids) return Response.json({ state: 'pending', reason: 'commit_pending', command_ids: ['cmd_1'] }, { status });
        expect(body.command_ids).toEqual(['cmd_1']);
        committed = true;
        return Response.json({ head_commit_id: 'vc_current' });
      }
      if (path.endsWith('/files/content')) return new Response(committed ? 'current' : 'stale');
      return undefined;
    };
    const response = await call(ownerSecret, s, '/files/content?path=%2Fworkspace%2Ffile');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('current');
  });

  test('an untrackable pending commit refuses the read instead of taking an unproven snapshot', async () => {
    const s = await volumeSession();
    await box(s, 'active');
    answer = (path) => path.endsWith('/commit')
      ? Response.json({ reason: 'commit_pending' }, { status: 503 })
      : new Response('stale');
    const response = await call(ownerSecret, s, '/files/content?path=%2Fworkspace%2Ffile');
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'workspace_volume_sync_pending' });
    expect(calls.map((c) => c.path)).toEqual([`/v1/volumes/kws-${s}/commit`]);
  });

  test.each(['stopped', 'archived'] as const)('a %s box whose final merge is pending refuses both reads until it lands', async (status) => {
    const s = await volumeSession();
    await box(s, 'active');
    let pending = true;
    answer = (path) => {
      if (path.endsWith('/health')) return Response.json(pending ? { status: 'degraded', reason: 'mount_unflushed' } : { status: 'ok' });
      if (path.endsWith('/files/content')) return new Response(pending ? 'stale' : 'current');
      if (path.endsWith('/files')) return Response.json({ entries: [{ path: '/fresh.txt', type: 'file' }] });
      return undefined;
    };
    await db.update(sessionSandboxes).set({ status, metadata: status === 'archived' ? { providerRemovedAt: new Date().toISOString() } : {} }).where(eq(sessionSandboxes.sessionId, s));
    const path = '/files/content?path=%2Fworkspace%2Ffile';
    for (const request of [path, '/files?path=%2Fworkspace']) {
      const response = await call(ownerSecret, s, request);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'workspace_volume_sync_pending' });
    }
    expect(calls.map((c) => c.path)).toEqual(Array(2).fill(`/v1/volumes/kws-${s}/health`));
    pending = false;
    expect(await (await call(ownerSecret, s, path)).text()).toBe('current');
    expect((await call(ownerSecret, s, '/files?path=%2Fworkspace')).status).toBe(200);
  });

  test('a read that began running does not serve the old head if the box stopped during its checkpoint', async () => {
    const s = await volumeSession();
    await box(s, 'active');
    answer = async (path, method) => {
      if (method === 'POST' && path.endsWith('/commit')) {
        await db.update(sessionSandboxes).set({ status: 'stopped' }).where(eq(sessionSandboxes.sessionId, s));
        return Response.json({ head_commit_id: 'vc_before_stop' });
      }
      if (path.endsWith('/health')) return Response.json({ status: 'degraded', reason: 'mount_unflushed' });
      return Response.json({ entries: [] });
    };
    const response = await call(ownerSecret, s, '/files?path=%2Fworkspace');
    expect(response.status).toBe(409);
    expect(response.headers.get('retry-after')).toBe('2');
    expect(await response.json()).toMatchObject({ code: 'workspace_volume_sync_pending' });
    expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([`POST /v1/volumes/kws-${s}/commit`, `GET /v1/volumes/kws-${s}/health`]);
  });

  test('a box that runs: a read that begins while an older commit is in flight waits for a commit that started after it', async () => {
    const s = await volumeSession();
    await box(s, 'active');
    let firstStarted = () => {};
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    let release = () => {};
    const held = new Promise<Response>((resolve) => {
      release = () => resolve(Response.json({ commit_id: 'vc_first' }));
    });
    let seen = 0;
    answer = (path, method) => {
      if (method !== 'POST' || !path.endsWith('/commit')) return undefined;
      seen += 1;
      if (seen > 1) return undefined;
      firstStarted();
      return held;
    };
    calls = [];
    const first = call(ownerSecret, s, '/files?path=%2Fworkspace');
    await started;
    // The box writes now; then a read begins while the first commit (made before that write) is still in flight.
    const second = call(ownerSecret, s, '/files/content?path=%2Fworkspace%2Fa.txt');
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    const order = calls.map((c) => `${c.method} ${c.path.replace(`kws-${s}`, 'kws')}`);
    const commitsAt = order.flatMap((line, i) => (line === 'POST /v1/volumes/kws/commit' ? [i] : []));
    expect(commitsAt).toHaveLength(2);
    expect(order.indexOf('GET /v1/volumes/kws/files/content')).toBeGreaterThan(commitsAt[1]);
  });

  test('a slow shared commit refuses readers within their freshness budget without serving stale files', async () => {
    setFreshenWaitForTests(50);
    const s = await volumeSession();
    await box(s, 'active');
    let release = () => {};
    const held = new Promise<Response>((resolve) => {
      release = () => resolve(Response.json({ head_commit_id: 'vc_late' }));
    });
    answer = (path, method) => method === 'POST' && path.endsWith('/commit') ? held : undefined;
    try {
      const began = performance.now();
      const responses = await Promise.all([
        call(ownerSecret, s, '/files?path=%2Fworkspace'),
        call(ownerSecret, s, '/files/content?path=%2Fworkspace%2Fa.txt'),
      ]);
      for (const response of responses) {
        expect(response.status).toBe(503);
        expect(response.headers.get('Retry-After')).toBe('2');
        expect(await response.json()).toMatchObject({ code: 'workspace_volume_sync_pending' });
      }
      expect(performance.now() - began).toBeLessThan(1_000);
      expect(calls.filter((c) => c.method === 'GET' && c.path.includes('/files'))).toEqual([]);
    } finally {
      release();
      setFreshenWaitForTests(0);
    }
  });

  test('a box that runs and whose writes cannot be committed: list and content refuse (503) instead of answering the older snapshot', async () => {
    const s = await volumeSession();
    await box(s, 'active');
    answer = (path, method) => (method === 'POST' && path.endsWith('/commit') ? Response.json({ code: 'commit_failed' }, { status: 503 }) : undefined);
    calls = [];
    expect((await call(ownerSecret, s, '/files?path=%2Fworkspace')).status).toBe(503);
    expect((await call(ownerSecret, s, '/files/content?path=%2Fworkspace%2Fa.txt')).status).toBe(503);
    expect(calls.filter((c) => c.method === 'GET' && c.path.includes('/files'))).toEqual([]);
  });

  describe('a box that stops or wakes while a read runs', () => {
    beforeEach(() => setFreshenWaitForTests(5_000));
    afterEach(() => setFreshenWaitForTests(0));

    test('the read waits for the last writes of a box that stopped a moment ago', async () => {
      const s = await volumeSession();
      await box(s, 'stopped');
      let looks = 0;
      answer = (path) =>
        path.endsWith('/health') ? Response.json(++looks < 3 ? { status: 'degraded', reason: 'mount_unflushed' } : { status: 'ok' })
        : path.endsWith('/files/content') ? new Response(looks < 3 ? 'stale' : 'current')
        : undefined;
      const response = await call(ownerSecret, s, '/files/content?path=%2Fworkspace%2Ffile');
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('current');
      expect(looks).toBe(3);
    });

    test.each([
      { status: 503, code: 'commit_failed' },
      { status: 503, code: 'guest_unavailable' },
      { status: 409, code: 'volume_busy' },
    ])('a commit storage refuses once with $status $code is sent again', async ({ status, code }) => {
      const s = await volumeSession();
      await box(s, 'active');
      let commits = 0;
      answer = (path, method) => (method === 'POST' && path.endsWith('/commit') && ++commits === 1 ? Response.json({ code }, { status }) : path.endsWith('/files') ? Response.json({ entries: [] }) : undefined);
      expect((await call(ownerSecret, s, '/files?path=%2Fworkspace')).status).toBe(200);
      expect(commits).toBe(2);
    });

    test('a stop that takes the mount from under the commit: the read goes on from the stopped volume', async () => {
      const s = await volumeSession();
      await box(s, 'active');
      const stopped = async () => {
        await db.update(sessionSandboxes).set({ status: 'stopped' }).where(eq(sessionSandboxes.sessionId, s));
        return Response.json({ code: 'mount_not_found' }, { status: 404 });
      };
      answer = (path, method) => (method === 'POST' && path.endsWith('/commit') ? stopped() : path.endsWith('/files') ? Response.json({ entries: [] }) : undefined);
      expect((await call(ownerSecret, s, '/files?path=%2Fworkspace')).status).toBe(200);
      expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([`POST /v1/volumes/kws-${s}/commit`, `GET /v1/volumes/kws-${s}/health`, `GET /v1/volumes/kws-${s}/files`]);
    });
  });

  test('a refused read says what storage said: a failure is a warning, a box that stops is not', async () => {
    const warn = spyOn(logger, 'warn');
    const info = spyOn(logger, 'info');
    const said = (spy: typeof warn) => spy.mock.calls.filter(([line]) => String(line).startsWith('[workspace-volume]')).map(([, meta]) => meta);
    try {
      const failing = await volumeSession();
      await box(failing, 'active');
      answer = (path) => (path.endsWith('/commit') ? Response.json({ code: 'a_storage_failure' }, { status: 503 }) : undefined);
      expect((await call(ownerSecret, failing, '/files?path=%2Fworkspace')).status).toBe(503);
      expect(said(warn)).toEqual([expect.objectContaining({ session_id: failing, storage_status: 503, storage_code: 'a_storage_failure' })]);
      const parked = await volumeSession();
      await box(parked, 'stopped');
      answer = (path) => (path.endsWith('/health') ? Response.json({ status: 'degraded', reason: 'merge_job_parked' }) : undefined);
      expect((await call(ownerSecret, parked, '/files?path=%2Fworkspace')).status).toBe(503);
      expect(said(warn)).toHaveLength(2);
      // The last merge of a stop takes seconds. One that hangs for minutes is a failure.
      answer = (path) => (path.endsWith('/health') ? Response.json({ status: 'degraded', reason: 'mount_unflushed', reasons: [{ code: 'mount_unflushed', age_seconds: 900 }] }) : undefined);
      expect((await call(ownerSecret, parked, '/files?path=%2Fworkspace')).status).toBe(503);
      answer = (path) => (path.endsWith('/health') ? Response.json({ status: 'degraded', reason: 'mount_unflushed', reasons: [{ code: 'mount_unflushed', age_seconds: 2 }] }) : undefined);
      warn.mockClear();
      expect((await call(ownerSecret, parked, '/files?path=%2Fworkspace')).status).toBe(409);
      expect(said(warn)).toEqual([]);
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  test('a write while a box starts or runs is refused, and Platinum gets no write', async () => {
    for (const status of ['provisioning', 'active'] as const) {
      const s = await volumeSession();
      await box(s, status);
      calls = [];
      expect(await (await call(ownerSecret, s, '')).json()).toMatchObject({ box: 'running', writable: false });
      const refused = await put(ownerSecret, s, '/workspace/a.txt', 'x');
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: 'workspace_volume_mounted' });
      expect((await post(ownerSecret, s, '/files/move', { from: '/workspace/a', to: '/workspace/b' })).status).toBe(409);
      expect(calls).toEqual([]);
    }
  });

  test('a stopped box: its drive-mode volume takes writes; a git-mode volume or a live mount refuses them', async () => {
    const s = await volumeSession();
    await box(s, 'stopped');
    expect(await (await call(ownerSecret, s, '')).json()).toMatchObject({ box: 'stopped', writable: true });
    expect((await put(ownerSecret, s, '/workspace/a.txt', 'x')).status).toBe(200);

    volumeInfo = { sync_mode: 'git', live_mounts: 0 };
    expect(await (await call(ownerSecret, s, '')).json()).toMatchObject({ box: 'stopped', writable: false });
    expect((await put(ownerSecret, s, '/workspace/a.txt', 'x')).status).toBe(409);

    volumeInfo = { sync_mode: 'drive', live_mounts: 1 };
    expect((await post(ownerSecret, s, '/files/mkdir', { path: '/workspace/d' })).status).toBe(409);
    expect(writes()).toEqual([`PUT /v1/volumes/kws-${s}/files/content`]);
  });

  test('a stopped box whose last writes are not in the volume yet: refused until its newest commit merges and its mount holds nothing unsaved', async () => {
    const s = await volumeSession();
    await box(s, 'stopped');
    // The box committed on stop; the merge into the head has not landed (measured: ~0.6 s later).
    // `vc_box0` is an older snapshot of the same mount, superseded: the merge job never merges it.
    mounts = [{ state: 'parked', unflushed: false, dirty_bytes: 0, last_commit_id: 'vc_box2' }];
    commits = [
      { id: 'vc_box2', kind: 'side', on_head: false, merged_from: [] },
      { id: 'vc_merge1', kind: 'merge', on_head: true, merged_from: ['vc_box1'] },
      { id: 'vc_box1', kind: 'side', on_head: false, merged_from: [] },
      { id: 'vc_box0', kind: 'side', on_head: false, merged_from: [] },
    ];
    expect(await (await call(ownerSecret, s, '')).json()).toMatchObject({ box: 'stopped', writable: false });
    expect(await (await put(ownerSecret, s, '/workspace/a.txt', 'x')).json()).toMatchObject({ code: 'workspace_volume_mounted' });

    commits = [{ id: 'vc_merge2', kind: 'merge', on_head: true, merged_from: ['vc_box2'] }, ...commits];
    expect((await put(ownerSecret, s, '/workspace/a.txt', 'x')).status).toBe(200);

    // A newest commit older than the commits read (20 API writes since): absence is no proof it merged, so
    // Platinum's health decides. Healthy: it merged long ago.
    const apiWrites = Array.from({ length: 20 }, (_, i) => ({ id: `vc_api${20 - i}`, kind: 'api', on_head: true, merged_from: [] }));
    commits = apiWrites;
    expect((await put(ownerSecret, s, '/workspace/a.txt', 'x')).status).toBe(200);
    expect(calls.at(-2)?.path).toBe(`/v1/volumes/kws-${s}/health`);
    // Its merge still queued (it failed while the API's writes moved the head): refused, nothing written.
    answer = (path) => (path.endsWith('/health') ? Response.json({ status: 'degraded', reason: 'merge_pending' }) : undefined);
    expect(await (await call(ownerSecret, s, '')).json()).toMatchObject({ box: 'stopped', writable: false });
    expect(await (await put(ownerSecret, s, '/workspace/a.txt', 'x')).json()).toMatchObject({ code: 'workspace_volume_mounted' });
    // An empty snapshot whose base is older than the commits read: the same.
    mounts = [{ state: 'parked', unflushed: false, dirty_bytes: 0, last_commit_id: 'vc_box3' }];
    commits = [{ id: 'vc_box3', kind: 'side', on_head: false, merged_from: [], base_id: 'vc_box2', stats: { changed_paths: 0, deleted_paths: 0 } }, ...apiWrites.slice(1)];
    expect((await put(ownerSecret, s, '/workspace/a.txt', 'x')).status).toBe(409);
    answer = () => undefined;
    expect((await put(ownerSecret, s, '/workspace/a.txt', 'x')).status).toBe(200);

    // A stop after no change: its snapshot changes nothing and is never merged; its base holds the writes.
    const changed = { changed_paths: 1, deleted_paths: 0 };
    const nothing = { changed_paths: 0, deleted_paths: 0 };
    mounts = [{ state: 'parked', unflushed: false, dirty_bytes: 0, last_commit_id: 'vc_box3' }];
    commits = [
      { id: 'vc_box3', kind: 'side', on_head: false, merged_from: [], base_id: 'vc_box2', stats: nothing },
      { id: 'vc_merge2', kind: 'merge', on_head: true, merged_from: ['vc_box2'] },
      { id: 'vc_box2', kind: 'side', on_head: false, merged_from: [], stats: changed },
    ];
    expect((await put(ownerSecret, s, '/workspace/a.txt', 'x')).status).toBe(200);
    // The same empty snapshot on a base whose change has not merged: refused.
    commits = [
      { id: 'vc_box3', kind: 'side', on_head: false, merged_from: [], base_id: 'vc_box2', stats: nothing },
      { id: 'vc_box2', kind: 'side', on_head: false, merged_from: [], stats: changed },
    ];
    expect((await put(ownerSecret, s, '/workspace/a.txt', 'x')).status).toBe(409);

    // A box that caught up with the API's writes commits them back and nothing merges: its files equal the head's.
    // Compared with the head of its time, not today's: a later API write (vc_api11) moved the head past it.
    commits = [
      { id: 'vc_api11', kind: 'api', on_head: true, merged_from: [], created_at: '2026-12-14T17:40:00Z' },
      { id: 'vc_box4', kind: 'side', on_head: false, merged_from: [], base_id: 'vc_box3', stats: changed, created_at: '2026-12-14T17:36:02Z' },
      { id: 'vc_api10', kind: 'api', on_head: true, merged_from: [], created_at: '2026-12-14T17:32:10Z' },
    ];
    mounts = [{ state: 'parked', unflushed: false, dirty_bytes: 0, last_commit_id: 'vc_box4' }];
    diffChanges = [];
    expect((await put(ownerSecret, s, '/workspace/a.txt', 'x')).status).toBe(200);
    expect(calls.filter((c) => c.path.endsWith('/diff')).at(-1)?.query).toBe('?from=vc_api10&to=vc_box4&limit=10000');
    // The same commit holding a file the head of its time lacks (the box's change, not merged yet): refused.
    diffChanges = [{ path: '/b.txt', change: 'added' }];
    expect((await put(ownerSecret, s, '/workspace/a.txt', 'x')).status).toBe(409);

    mounts = [{ state: 'parked', unflushed: true, dirty_bytes: 0, last_commit_id: 'vc_box2' }];
    expect((await put(ownerSecret, s, '/workspace/a.txt', 'x')).status).toBe(409);
    mounts = [{ state: 'parked', unflushed: false, dirty_bytes: 4096, last_commit_id: 'vc_box2' }];
    expect((await put(ownerSecret, s, '/workspace/a.txt', 'x')).status).toBe(409);
    expect(writes()).toEqual(Array(5).fill(`PUT /v1/volumes/kws-${s}/files/content`));
  });

  test('a removed box no longer mounts the volume: even a git-mode volume takes writes; one being removed does not', async () => {
    volumeInfo = { sync_mode: 'git', live_mounts: 0 };
    const removed = await volumeSession();
    await box(removed, 'archived', { providerRemovedAt: new Date().toISOString() });
    expect((await put(ownerSecret, removed, '/workspace/a.txt', 'x')).status).toBe(200);
    const removing = await volumeSession();
    await box(removing, 'archived');
    expect((await put(ownerSecret, removing, '/workspace/a.txt', 'x')).status).toBe(409);
  });

  test('a save from a stale version answers 409 file_changed and names the version it was based on', async () => {
    const s = await volumeSession();
    answer = (_path, method) => (method === 'PUT' ? Response.json({ code: 'precondition_failed' }, { status: 412 }) : undefined);
    const stale = await put(ownerSecret, s, '/workspace/a.txt', 'mine', { 'if-match': '"v1"' });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'file_changed' });
    expect(calls.find((c) => c.method === 'PUT')?.headers.get('if-match')).toBe('"v1"');
    // A create-only write over an existing file loses: 409, nothing replaced.
    answer = (_path, method) => (method === 'PUT' ? Response.json({ code: 'path_exists' }, { status: 409 }) : undefined);
    const taken = await call(ownerSecret, s, `/files/content?${new URLSearchParams({ path: '/workspace/a.txt', overwrite: 'false' })}`, { method: 'PUT', body: 'x' });
    expect(taken.status).toBe(409);
    expect(calls.filter((c) => c.method === 'PUT').at(-1)?.query).toBe('?path=%2Fa.txt&overwrite=false');
  });

  test('a path outside /workspace or with a dot segment is refused before storage', async () => {
    const s = await volumeSession();
    for (const path of ['/etc/passwd', '/workspace/../etc', '../x', 'a/./b', '/workspace2/x']) {
      expect((await call(ownerSecret, s, `/files/content?${new URLSearchParams({ path })}`)).status).toBe(400);
      expect((await put(ownerSecret, s, path, 'x')).status).toBe(400);
    }
    expect((await put(ownerSecret, s, '/workspace', 'x')).status).toBe(400);
    expect((await post(ownerSecret, s, '/files/move', { from: '/workspace/a', to: '/workspace/a/b' })).status).toBe(400);
    expect(calls.filter((c) => c.path.includes('/files'))).toEqual([]);
  });

  test('a name that starts or ends with a space is its own file or folder: storage gets the exact path, never its trimmed sibling', async () => {
    const s = await volumeSession();
    expect((await call(ownerSecret, s, `/files?${new URLSearchParams({ path: '/workspace/dir ' })}`)).status).toBe(200);
    expect((await call(ownerSecret, s, `/files/content?${new URLSearchParams({ path: '/workspace/report.txt ' })}`)).status).toBe(200);
    expect((await put(ownerSecret, s, ' notes.txt', 'x')).status).toBe(200);
    expect((await post(ownerSecret, s, '/files/mkdir', { path: '/workspace/dir ' })).status).toBe(200);
    expect((await post(ownerSecret, s, '/files/move', { from: '/workspace/dir /a.txt', to: '/workspace/dir/a.txt  ' })).status).toBe(200);
    expect((await call(ownerSecret, s, `/files?${new URLSearchParams({ path: '/workspace/report.txt ' })}`, { method: 'DELETE' })).status).toBe(200);
    const files = calls.filter((c) => c.path.includes('/files'));
    expect(files.map((c) => (c.method === 'POST' ? JSON.parse(c.body) : new URLSearchParams(c.query).get('path')))).toEqual([
      '/dir ',
      '/report.txt ',
      '/ notes.txt',
      { path: '/dir ' },
      { src: '/dir /a.txt', dst: '/dir/a.txt  ', overwrite: false },
      '/report.txt ',
    ]);
    // A trailing space keeps a refused type refused.
    expect((await put(ownerSecret, s, '/workspace/tool.exe ', 'MZ')).status).toBe(415);
    expect((await post(ownerSecret, s, '/files/move', { from: '/workspace/notes.txt', to: '/workspace/notes.exe ' })).status).toBe(415);
    expect(calls.filter((c) => c.path.includes('/files'))).toHaveLength(6);
  });

  test('the upload type policy applies: an executable is refused with 415, written or renamed to', async () => {
    const s = await volumeSession();
    const refused = await call(ownerSecret, s, `/files/content?${new URLSearchParams({ path: '/workspace/tool.exe' })}`, {
      method: 'PUT',
      body: new Uint8Array([0x4d, 0x5a, 0x90, 0x00]),
      headers: { 'content-type': 'application/octet-stream' },
    });
    expect(refused.status).toBe(415);
    // The path the bytes land at is judged: a trailing slash names the same file.
    const trailing = await call(ownerSecret, s, `/files/content?${new URLSearchParams({ path: '/workspace/tool.exe/' })}`, {
      method: 'PUT',
      body: 'plain text',
      headers: { 'content-type': 'text/plain' },
    });
    expect(trailing.status).toBe(415);
    // A checked file is not renamed to a refused name either.
    for (const to of ['/workspace/notes.exe', '/workspace/notes.exe/', 'notes.exe//']) {
      expect((await post(ownerSecret, s, '/files/move', { from: '/workspace/notes.txt', to })).status).toBe(415);
    }
    expect(writes()).toEqual([]);
  });

  test('access: no volume 404; a stranger 403 (the project gate, as for the session drives); anonymous 401; another session’s credential reads but does not write; its own write while its box runs is refused', async () => {
    const plain = await volumeSession(false);
    expect(await (await call(ownerSecret, plain, '/files')).json()).toMatchObject({ code: 'no_workspace_volume' });

    const s = await volumeSession();
    calls = [];
    expect((await call(strangerSecret, s, '/files')).status).toBe(403);
    expect(calls).toEqual([]);
    expect((await app.request(`/v1/projects/${project.project_id}/sessions/${s}/workspace-volume`)).status).toBe(401);
    expect((await call(ownerSecret, 'not-a-uuid', '')).status).toBe(400);

    // A session credential works while its session's box runs.
    const other = await volumeSession();
    await db.update(projectSessions).set({ status: 'running' }).where(eq(projectSessions.sessionId, other));
    await box(other, 'active');
    const otherToken = await createAccountToken({ accountId: project.account_id, userId: OWNER, projectId: project.project_id, sessionId: other, name: 'workspace-volume-files-other' });
    minted.push(otherToken.tokenId);
    expect((await call(otherToken.secretKey, s, '/files')).status).toBe(200);
    const refused = await put(otherToken.secretKey, s, '/workspace/a.txt', 'x');
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'session_read_only' });
    // Its own volume while its box runs: write through the box.
    expect(await (await put(otherToken.secretKey, other, '/workspace/a.txt', 'x')).json()).toMatchObject({ code: 'workspace_volume_mounted' });
  });
});
