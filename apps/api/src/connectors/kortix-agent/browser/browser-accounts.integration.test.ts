/**
 * Real-Postgres contract for the Browser connector, the agent half through the
 * real connector gateway (`handleCall(makeDbGatewayDeps(...))` → egress → the
 * in-process `agent.mcp.kortix.com/browser` server), the person half through
 * the service the routes call. Platinum is a fake transport
 * (`setPlatinumBrowsersFetchForTests`); the rows, the lease SQL, the per-call
 * token, the compute meter, the invariant sweep and the browser sweep are real.
 *
 * Proves: connect saves only a browser that holds a sign-in, and a first
 * connect that is cancelled leaves nothing; open makes a restricted-CDP browser
 * on the account's sealed profile with the account's settings (managed exit in
 * its country, display, OS, idle timeout, hard stop from its longest lease), hands
 * the CDP URL back only under caller_only, and opens a `browser` compute window
 * for the session; one browser per account; report_signed_out; close saves,
 * deletes, closes the run (with Platinum's proxy bytes) and the window; the
 * compute invariant counts a browser window as healthy only while its run is
 * open and closes it when the run closed; the proxy charge feed finds the
 * workspace by the browser's sandbox; the flag off refuses every call; a forged
 * Bearer is 401; a settings change applies at the next open and reports an
 * identity change, a custom proxy's credentials are sealed on the account (never a
 * project secret: nothing lists, writes, binds or resolves them but the account's own
 * open), and an older proxy secret is moved onto its account; a re-added account
 * starts a new profile; a create that finishes after its lease ended is not bound;
 * the sweep never clears a lease renewed after it read it; the sweep ends an
 * expired lease (saving first, resuming a browser an idle timeout paused),
 * stamps a running browser alive, stops the compute window of an idle-paused
 * browser and reopens it when it runs again, frees an account whose browser
 * Platinum deleted, and deletes a removed account's profile.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';

process.env.PLATINUM_API_URL = 'https://platinum.invalid';
process.env.PLATINUM_API_KEY = 'pt_test_browsers';
process.env.API_KEY_SECRET ||= 'browser-accounts-test-secret-0123456789abcdef';

const { accountMemberships, accounts, browserAccountRuns, browserAccounts, connectorActions, connectorConnections, connectors, projectSecrets, projectSessions, projects, sandboxComputeSessions, sessionLifecycleCommands } =
  await import('@kortix/db');
const { and, eq, isNull, like } = await import('drizzle-orm');
const { db } = await import('../../../shared/db');
const { makeDbGatewayDeps } = await import('../../db-deps-gateway');
const { handleCall } = await import('../../gateway');
const { normalizeMcp } = await import('../../normalize');
const { kortixAgentTools, toolListing } = await import('../catalog');
const { kortixAgentMcpUrl } = await import('../host');
const { dispatchKortixAgentMcp } = await import('../server');
const { ensureKortixAgentAccount } = await import('../provision');
const platinumModule = await import('./platinum');
const { setPlatinumBrowsersFetchForTests } = platinumModule;
const { sweepBrowserAccounts } = await import('./sweep');
const { cancelConnect, completeConnect, deleteBrowserAccount, getBrowserAccountView, startConnect, updateBrowserAccountSettings } = await import('./accounts');
const { decryptProjectSecret, confineSharedProjectSecretToConnector, listProjectSecretNamesForConsumer, resolveProjectSecretForConsumer, writeSharedProjectSecret } = await import(
  '../../../projects/surface'
);
const { createBrowserAccount } = await import('./accounts');
const { runWithContext } = await import('../../../lib/request-context');
const { setImpersonationContext } = await import('../../../shared/impersonation');
const { legacyProxySecretName } = await import('./proxy-credentials');
const { countBillingInvariantViolations, countStaleLivenessWindows, reconcileOrphanComputeSessions } = await import(
  '../../../billing/services/compute-invariant-sweep'
);
const { residentialProxyChargeDeps } = await import('../../../billing/services/residential-proxy-charges');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const CONNECTOR = crypto.randomUUID();
const CONNECTION = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const SESSION_A = crypto.randomUUID();
const SESSION_B = crypto.randomUUID();

interface PlatinumCall {
  method: string;
  path: string;
  body: Record<string, unknown>;
}
const calls: PlatinumCall[] = [];
let browsers = 0;
let profiles = 0;
let savedCookies = 4;
/** Creates that answer `409 in_progress` before they land (a cold start). */
let slowStarts = 0;
/** Idempotency-Key → the browser it created. */
const byKey = new Map<string, string>();
/** Every browser's metadata, for the metadata listing. */
const tags = new Map<string, Record<string, string>>();
/** GET answers: a browser id → its status, or 404 when absent. */
const browserStatus = new Map<string, string>();

/** Pages Kortix opened over CDP before handing out a live view: [browser, url]. */
const pagesOpened: Array<[string, string]> = [];
platinumModule.setOpenPageForTests(async (cdpUrl, url) => {
  pagesOpened.push([/brw_[^/?]+/.exec(cdpUrl)?.[0] ?? cdpUrl, url]);
});

/** Runs when Platinum receives a call, before it answers: a test changes the row mid-flight. */
let onPlatinumCall: ((method: string, path: string) => Promise<void>) | null = null;

setPlatinumBrowsersFetchForTests(async (url, init) => {
  const method = init?.method ?? 'GET';
  const path = new URL(url).pathname;
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
  calls.push({ method, path, body });
  if (onPlatinumCall) await onPlatinumCall(method, path);
  const browserId = /^\/v1\/browsers\/(brw_[^/]+)/.exec(path)?.[1];
  if (method === 'POST' && path === '/v1/browsers/profiles') {
    profiles += 1;
    return Response.json({ id: `bpf_new${profiles}` }, { status: 201 });
  }
  if (method === 'GET' && path === '/v1/browsers') {
    const want = [...new URL(url).searchParams].filter(([k]) => k.startsWith('metadata[')).map(([k, v]) => [k.slice(9, -1), v] as const);
    const rows = [...tags].filter(([, m]) => want.every(([k, v]) => m[k] === v)).map(([id]) => ({ id, status: browserStatus.get(id) ?? 'deleted' }));
    return Response.json({ rows, total: rows.length });
  }
  if (method === 'POST' && path === '/v1/browsers') {
    const key = (init?.headers as Record<string, string>)['Idempotency-Key']!;
    let id = byKey.get(key);
    if (!id) {
      browsers += 1;
      id = `brw_${browsers}`;
      byKey.set(key, id);
      tags.set(id, body.metadata as Record<string, string>);
      browserStatus.set(id, 'starting');
    }
    if (slowStarts > 0) {
      slowStarts -= 1;
      return Response.json({ error: 'A create with this Idempotency-Key is still running', code: 'in_progress' }, { status: 409 });
    }
    browserStatus.set(id, 'running');
    const n = id.slice(4);
    // A sign-in browser answers no CDP URL here, so the test opens no WebSocket.
    const purpose = (body.metadata as Record<string, string> | undefined)?.kortix_purpose;
    return Response.json(
      {
        id,
        status: 'running',
        sandbox_id: `sbx_${n}`,
        ...(purpose === 'agent' ? { cdp_url: `wss://cdp.invalid/${id}?t=secret${n}`, cdp_url_expires_at: '2026-12-05T12:00:00Z' } : {}),
      },
      { status: 201 },
    );
  }
  if (method === 'GET' && path === '/v1/regions') return Response.json([{ region: 'eu-west', label: 'EU West' }, { region: 'us-east', label: 'US East' }]);
  if (method === 'POST' && browserId && path.endsWith('/resume')) {
    if (browserStatus.get(browserId) !== 'paused') return Response.json({ error: 'browser is not paused', code: 'browser_not_paused' }, { status: 409 });
    browserStatus.set(browserId, 'running');
    return Response.json({ id: browserId, status: 'running' });
  }
  if (method === 'POST' && browserId && path.endsWith('/cdp-url')) return Response.json({ cdp_url: `wss://cdp.invalid/${browserId}?t=fresh`, expires_at: '2026-12-05T12:30:00Z' });
  if (method === 'POST' && browserId && path.endsWith('/live-url')) {
    return Response.json({ id: 'lvl_1', url: `https://live.invalid/#${browserId}-control`, expires_at: '2026-12-05T12:30:00Z' }, { status: 201 });
  }
  if (method === 'POST' && browserId && path.endsWith('/save-profile')) return Response.json({ cookie_count: savedCookies, origins: ['https://www.example.com'] });
  if (method === 'GET' && browserId) {
    const status = browserStatus.get(browserId);
    if (!status) return Response.json({ error: 'not found', code: 'not_found' }, { status: 404 });
    return Response.json({ id: browserId, status, sandbox_id: `sbx_${browserId.slice(4)}`, usage: { running_seconds: 60, residential_bytes: 1_048_576 } });
  }
  if (method === 'DELETE' && browserId) {
    browserStatus.delete(browserId);
    return Response.json({ id: browserId, status: 'deleted' });
  }
  if (method === 'DELETE' && path.startsWith('/v1/browsers/profiles/')) return Response.json({ id: path.split('/').pop(), deleted: true });
  return Response.json({ error: `unexpected ${method} ${path}` }, { status: 500 });
});

type Output = Record<string, unknown>;

/** A call through the gateway; `account` is the `--account` it names (null: none). */
async function call(sessionId: string | null, actionPath: string, args: Record<string, unknown> = {}, account: string | null = CONNECTION) {
  const principal = {
    userId: OWNER,
    accountId: ACCOUNT,
    projectId: PROJECT,
    sessionId,
    subject: { userId: OWNER, groupIds: [] },
    agentGrant: null,
    requestedConnectorAccount: account,
  };
  return handleCall(makeDbGatewayDeps(principal as never), {
    projectId: PROJECT,
    accountId: ACCOUNT,
    subject: { userId: OWNER, groupIds: [] },
    sessionId,
    connectorSlug: 'kortix-browser',
    actionPath,
    args,
  });
}

const output = (result: Awaited<ReturnType<typeof call>>): Output => {
  if (result.status !== 'ok' || (result as { upstreamError?: string }).upstreamError) throw new Error(`expected ok, got ${JSON.stringify(result)}`);
  return (result as { output?: unknown; data?: unknown }).output as Output;
};

/** A tool refusal: the in-process server answers MCP `isError`, which the gateway reports as `upstreamError`. */
const refusal = (result: Awaited<ReturnType<typeof call>>): string => {
  const text = (result as { upstreamError?: string }).upstreamError;
  if (!text) throw new Error(`expected a tool refusal, got ${JSON.stringify(result)}`);
  return text;
};

async function accountRow(connectionId: string = CONNECTION) {
  const [row] = await db.select().from(browserAccounts).where(eq(browserAccounts.connectionId, connectionId));
  return row;
}

async function runOf(browserId: string) {
  const [run] = await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.platinumBrowserId, browserId));
  return run;
}

async function windowOf(runId: string) {
  const [row] = await db.select().from(sandboxComputeSessions).where(eq(sandboxComputeSessions.sandboxId, runId));
  return row;
}

async function setFlag(on: boolean) {
  await db.update(projects).set({ metadata: { experimental: { platinum_browser: on } } }).where(eq(projects.projectId, PROJECT));
}

async function addAccount(connectionId: string, label: string, state: 'connecting' | 'connected', profileId: string | null) {
  await db.insert(connectorConnections).values({
    connectionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    connectorId: CONNECTOR,
    label,
    ownerType: 'project',
    isDefault: connectionId === CONNECTION,
  });
  if (state === 'connected') await ensureKortixAgentAccount({ projectId: PROJECT, connectorId: CONNECTOR, connectionId, service: 'browser' });
  await db.insert(browserAccounts).values({
    connectionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    connectorId: CONNECTOR,
    siteOrigin: 'https://www.example.com',
    startUrl: 'https://www.example.com/login',
    country: 'DE',
    // The main account's own settings: every open must carry them.
    settings: connectionId === CONNECTION ? { proxy: 'managed', display: 'headless', os: 'windows', idle_minutes: 15, max_minutes: 90 } : {},
    state,
    platinumProfileId: profileId,
  });
}

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'browser-connector-contract' });
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: 'browser-connector-contract',
    repoUrl: 'https://example.test/browser-connector-contract.git',
    metadata: { experimental: { platinum_browser: true } },
  });
  // Two private sessions of the owner: each is a lease holder of its own.
  for (const sessionId of [SESSION_A, SESSION_B]) {
    await db.insert(projectSessions).values({
      sessionId,
      accountId: ACCOUNT,
      projectId: PROJECT,
      branchName: sessionId,
      agentName: 'kortix',
      status: 'stopped',
      createdBy: OWNER,
      visibility: 'private',
    });
  }
  await db.insert(connectors).values({
    connectorId: CONNECTOR,
    accountId: ACCOUNT,
    projectId: PROJECT,
    slug: 'kortix-browser',
    name: 'Browser',
    providerType: 'mcp',
    config: { url: kortixAgentMcpUrl('browser'), auth: { type: 'bearer' } },
  });
  for (const action of normalizeMcp(kortixAgentTools('browser').map(toolListing) as never[])) {
    await db.insert(connectorActions).values({
      connectorId: CONNECTOR,
      path: action.path,
      name: action.name,
      description: action.description,
      inputSchema: action.inputSchema as Record<string, unknown>,
      risk: action.risk,
      binding: action.binding as Record<string, unknown>,
    });
  }
  await addAccount(CONNECTION, 'Example (demo@example.test)', 'connected', 'bpf_test');
});

afterAll(async () => {
  platinumModule.setOpenPageForTests(null);
  setPlatinumBrowsersFetchForTests(null);
  await db.delete(sandboxComputeSessions).where(eq(sandboxComputeSessions.accountId, ACCOUNT));
  await db.delete(browserAccountRuns).where(eq(browserAccountRuns.accountId, ACCOUNT));
  await db.delete(browserAccounts).where(eq(browserAccounts.accountId, ACCOUNT));
  await db.delete(projects).where(eq(projects.projectId, PROJECT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

test('connect: Done with no cookie keeps the window open; with a sign-in it saves, closes and connects', async () => {
  const pending = crypto.randomUUID();
  await addAccount(pending, 'Pending (demo2@example.test)', 'connecting', null);
  // A cold start: the first answer is `starting`, the next one picks up the same browser.
  slowStarts = 1;
  expect(await startConnect({ projectId: PROJECT, connectionId: pending, userId: OWNER })).toEqual({ status: 'starting', retry_after_ms: 3_000 });
  const key = (await accountRow(pending))!.pendingBrowserKey;
  expect(key).toMatch(/^kortix-connect-/);
  const before = browsers;
  const link = await startConnect({ projectId: PROJECT, connectionId: pending, userId: OWNER });
  expect(link).toMatchObject({ status: 'ready', live_url: expect.stringMatching(/^https:\/\/live\.invalid\/#brw_\d+-control$/) });
  expect(browsers).toBe(before);
  expect((await accountRow(pending))!.pendingBrowserKey).toBeNull();
  const browserId = (await accountRow(pending))!.platinumBrowserId!;
  expect(calls.find((c) => c.method === 'POST' && c.path === '/v1/browsers/profiles')?.body).toMatchObject({ exportable: false });
  expect(calls.find((c) => c.path === `/v1/browsers/${browserId}/live-url`)?.body).toEqual({ mode: 'control', ttl_seconds: 1200 });
  // The live view opens on the sign-in page: Kortix navigated the browser there first (a control link has no address bar).
  expect(pagesOpened).toContainEqual([browserId, 'https://www.example.com/login']);
  const linkCall = calls.findIndex((c) => c.path === `/v1/browsers/${browserId}/live-url`);
  expect(linkCall).toBeGreaterThan(calls.findIndex((c) => c.path === `/v1/browsers/${browserId}/cdp-url`));
  const run = (await runOf(browserId))!;
  expect(run).toMatchObject({ purpose: 'connect', userId: OWNER, sessionId: null, closedAt: null });
  expect(await windowOf(run.runId)).toMatchObject({ workloadType: 'browser', state: 'active', actorUserId: OWNER, cpuCores: 2, memoryGb: 2, diskGb: 10 });

  savedCookies = 0;
  await expect(completeConnect({ projectId: PROJECT, connectionId: pending, userId: OWNER })).rejects.toMatchObject({ status: 422, code: 'browser_account_not_signed_in' });
  expect((await accountRow(pending))!.platinumBrowserId).toBe(browserId);

  savedCookies = 4;
  const done = await completeConnect({ projectId: PROJECT, connectionId: pending, userId: OWNER });
  expect(done.account).toMatchObject({ state: 'connected', in_use: null, usage: { proxy_bytes: 1_048_576 } });
  expect(JSON.stringify(done)).not.toContain('bpf_');
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/v1/browsers/${browserId}`)).toBe(true);
  expect(await runOf(browserId)).toMatchObject({ closeReason: 'connected', proxyBytes: 1_048_576 });
  expect((await windowOf(run.runId))?.endedAt).not.toBeNull();

  // Disconnect deletes the profile and revokes the account.
  await deleteBrowserAccount({ projectId: PROJECT, connectionId: pending });
  expect(calls.some((c) => c.method === 'DELETE' && c.path === '/v1/browsers/profiles/bpf_new1')).toBe(true);
  expect(await accountRow(pending)).toBeUndefined();
});

test('an agent open that outlives a cold start answers browser_account_starting, then the same browser', async () => {
  slowStarts = 1;
  expect(refusal(await call(SESSION_A, 'open'))).toContain('browser_account_starting');
  const before = browsers;
  expect(output(await call(SESSION_A, 'open')).reused).toBe(false);
  expect(browsers).toBe(before);
  output(await call(SESSION_A, 'close', { save: false }));
});

test('a create nobody waited for is found by its tags and deleted with the lease; another environment’s browser of the same account is left alone', async () => {
  slowStarts = 1;
  expect(refusal(await call(SESSION_A, 'open'))).toContain('browser_account_starting');
  const stray = `brw_${browsers}`;
  expect(browserStatus.get(stray)).toBe('starting');
  // Another environment on the shared Platinum key created a browser for an account with the same id.
  const row = (await accountRow())!;
  tags.set('brw_foreign', { kortix_browser_account: row.browserAccountId, kortix_purpose: 'agent', 'kortix.managed': `v2-${'f'.repeat(64)}` });
  browserStatus.set('brw_foreign', 'running');
  // The session never came back: its lease runs out.
  await db.update(browserAccounts).set({ leaseExpiresAt: new Date(Date.now() - 1_000) }).where(eq(browserAccounts.connectionId, CONNECTION));
  expect((await sweepBrowserAccounts()).leasesEnded).toBe(1);
  expect(browserStatus.has(stray)).toBe(false);
  expect(browserStatus.get('brw_foreign')).toBe('running');
  tags.delete('brw_foreign');
  browserStatus.delete('brw_foreign');
  expect(await accountRow()).toMatchObject({ pendingBrowserKey: null, leaseHolder: null, platinumBrowserId: null });
});

test('a sign-in window asked twice at once (a dialog mounted twice) opens one browser, and Done saves the one the person used', async () => {
  const twice = crypto.randomUUID();
  await addAccount(twice, 'Twice (demo4@example.test)', 'connected', 'bpf_twice');
  const answers = await Promise.all([
    startConnect({ projectId: PROJECT, connectionId: twice, userId: OWNER }),
    startConnect({ projectId: PROJECT, connectionId: twice, userId: OWNER }),
  ]);
  const row = (await accountRow(twice))!;
  const browserId = row.platinumBrowserId!;
  // Platinum was asked for one browser for this account (one Idempotency-Key), never two.
  expect([...tags].filter(([, m]) => m.kortix_browser_account === row.browserAccountId).map(([id]) => id)).toEqual([browserId]);
  // Every answer is this one browser's window (or still starting, asking again for it).
  for (const answer of answers) if (answer.status === 'ready') expect(answer.live_url).toContain(`#${browserId}-`);
  expect(await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.platinumBrowserId, browserId))).toHaveLength(1);
  await cancelConnect({ projectId: PROJECT, connectionId: twice, userId: OWNER });
  expect(browserStatus.has(browserId)).toBe(false);
});

test('a first connect that is cancelled leaves no account and no profile', async () => {
  const pending = crypto.randomUUID();
  await addAccount(pending, 'Cancelled (demo3@example.test)', 'connecting', null);
  await startConnect({ projectId: PROJECT, connectionId: pending, userId: OWNER });
  const browserId = (await accountRow(pending))!.platinumBrowserId!;
  expect(await cancelConnect({ projectId: PROJECT, connectionId: pending, userId: OWNER })).toEqual({ account: null });
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/v1/browsers/${browserId}`)).toBe(true);
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/v1/browsers/profiles/bpf_new${profiles}`)).toBe(true);
  expect(await accountRow(pending)).toBeUndefined();
  expect(calls.some((c) => c.path.endsWith('/save-profile') && c.path.includes(browserId))).toBe(false);
});

test('open: a restricted-CDP browser on the sealed profile, the CDP URL only under caller_only, a browser compute window for the session', async () => {
  const before = browsers;
  const out = output(await call(SESSION_A, 'open'));
  const browserId = `brw_${before + 1}`;
  const create = calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').at(-1)!;
  expect(create.body).toMatchObject({
    profile_id: 'bpf_test',
    cdp_access: 'restricted',
    proxy: { type: 'managed', country: 'DE' },
    fingerprint: { country: 'DE', platform: 'windows' },
    headful: false,
    idle_timeout_minutes: 15,
    max_duration_minutes: 100,
    on_expire: 'delete',
    metadata: { kortix_project: PROJECT, kortix_session: SESSION_A, kortix_purpose: 'agent' },
  });
  expect((out.caller_only as Output).cdp_url).toBe(`wss://cdp.invalid/${browserId}?t=secret${before + 1}`);
  const { caller_only: _secret, ...visible } = out;
  expect(JSON.stringify(visible)).not.toContain('t=secret');
  expect(visible).toMatchObject({ account: 'Example (demo@example.test)', site: 'https://www.example.com', state: 'connected', reused: false });
  expect(await accountRow()).toMatchObject({ leaseKind: 'agent', leaseHolder: `session:${SESSION_A}`, platinumBrowserId: browserId });
  const run = (await runOf(browserId))!;
  expect(run).toMatchObject({ sessionId: SESSION_A, purpose: 'agent', platinumSandboxId: `sbx_${before + 1}`, closedAt: null });
  expect(await windowOf(run.runId)).toMatchObject({ workloadType: 'browser', state: 'active', sessionId: SESSION_A, provider: 'platinum' });
  // The billing invariant reads an open run as a live box: no violation, nothing to close.
  expect(await countBillingInvariantViolations()).toBe(0);
  expect((await reconcileOrphanComputeSessions()).closed).toBe(0);
  // The proxy charge feed finds the workspace and the session by the browser's sandbox.
  expect(await residentialProxyChargeDeps.box(`sbx_${before + 1}`)).toEqual({ accountId: ACCOUNT, sessionId: SESSION_A });
});

test('one browser per account: another session is refused; the holder gets its browser back with a fresh URL', async () => {
  const before = browsers;
  expect(refusal(await call(SESSION_B, 'open'))).toContain('browser_account_busy');
  // One browser per session: an open with no account names the account this session holds and the call to make.
  const accountless = refusal(await call(SESSION_A, 'open', {}, null));
  expect(accountless).toContain('session_browser_account_open');
  expect(accountless).toContain('open --account "Example (demo@example.test)"');
  expect(browsers).toBe(before);
  const again = output(await call(SESSION_A, 'open', { minutes: 90 }));
  expect(again.reused).toBe(true);
  expect((again.caller_only as Output).cdp_url).toBe(`wss://cdp.invalid/brw_${before}?t=fresh`);
  expect(browsers).toBe(before);
  expect(output(await call(SESSION_A, 'status')).open).toMatchObject({ by_you: true });
});

test('report_signed_out marks the account signed out and names the page for the person', async () => {
  const out = output(await call(SESSION_A, 'report_signed_out', { note: 'redirected to /login' }));
  expect(out).toMatchObject({ state: 'signed_out' });
  expect(String(out.person_url)).toContain(`browser_account=${CONNECTION}`);
  expect(await accountRow()).toMatchObject({ state: 'signed_out', stateReason: 'redirected to /login' });
});

test('close saves into the profile, deletes the browser, ends the lease, and closes the run and its compute window', async () => {
  const browserId = (await accountRow())!.platinumBrowserId!;
  const out = output(await call(SESSION_A, 'close'));
  expect(out).toMatchObject({ closed: true, saved: { cookie_count: 4 } });
  const saveAt = calls.findIndex((c) => c.path === `/v1/browsers/${browserId}/save-profile`);
  const deleteAt = calls.findIndex((c) => c.method === 'DELETE' && c.path === `/v1/browsers/${browserId}`);
  expect(saveAt).toBeGreaterThanOrEqual(0);
  expect(deleteAt).toBeGreaterThan(saveAt);
  expect(await accountRow()).toMatchObject({ leaseHolder: null, leaseExpiresAt: null, platinumBrowserId: null });
  const run = (await runOf(browserId))!;
  expect(run).toMatchObject({ closeReason: 'closed', proxyBytes: 1_048_576 });
  expect(await windowOf(run.runId)).toMatchObject({ state: 'finalized' });
  // Closing again is a no-op.
  expect(output(await call(SESSION_A, 'close')).closed).toBe(false);
  // The account shows every closed run's proxy bytes, as Platinum reported them.
  const runs = await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.browserAccountId, (await accountRow())!.browserAccountId));
  const view = await getBrowserAccountView(PROJECT, CONNECTION, OWNER);
  expect(view.usage.proxy_bytes).toBe(runs.reduce((sum, r) => sum + (r.proxyBytes ?? 0), 0));
  expect(view.usage.proxy_bytes).toBeGreaterThanOrEqual(1_048_576);
  expect(view.usage.seconds).toBeGreaterThanOrEqual(0);
});

test('retirement tolerates a failed usage read, but a failed delete leaves the run open; repeated close is inert', async () => {
  const browserId = 'brw_retirement_failure';
  browserStatus.set(browserId, 'running');
  await db.update(browserAccounts).set({ platinumBrowserId: browserId, leaseKind: 'agent', leaseHolder: `session:${SESSION_A}`, leaseExpiresAt: new Date(Date.now() + 60_000) }).where(eq(browserAccounts.connectionId, CONNECTION));
  const row = await accountRow();
  if (!row) throw new Error('synthetic browser account missing');
  await db.insert(browserAccountRuns).values({ browserAccountId: row.browserAccountId, accountId: ACCOUNT, projectId: PROJECT, sessionId: SESSION_A, purpose: 'agent', platinumBrowserId: browserId });
  let failDelete = true;
  onPlatinumCall = async (method, path) => {
    if (path !== `/v1/browsers/${browserId}`) return;
    if (method === 'GET' || (method === 'DELETE' && failDelete)) throw new Error('synthetic retirement transport failure');
  };
  try {
    expect(JSON.stringify(await call(SESSION_A, 'close'))).toContain('Browser close failed');
    expect(await runOf(browserId)).toMatchObject({ closedAt: null });
    expect(await accountRow()).toMatchObject({ platinumBrowserId: browserId });
    failDelete = false;
    expect(output(await call(SESSION_A, 'close')).closed).toBe(true);
    const closedAt = (await runOf(browserId))?.closedAt;
    expect(closedAt).toBeInstanceOf(Date);
    expect(output(await call(SESSION_A, 'close')).closed).toBe(false);
    expect((await runOf(browserId))?.closedAt).toEqual(closedAt);
  } finally {
    onPlatinumCall = null;
  }
});

test('settings: a change applies at the next open, and a changed country on a signed-in account is reported', async () => {
  await db.update(browserAccounts).set({ lastSavedAt: new Date() }).where(eq(browserAccounts.connectionId, CONNECTION));
  const changed = await updateBrowserAccountSettings({
    projectId: PROJECT,
    connectionId: CONNECTION,
    userId: OWNER,
    settings: { country: 'FR', display: 'headful', region: 'eu-west', locale: 'fr-BE' },
    euBoundary: false,
  });
  expect(changed).toMatchObject({ identity_changed: ['country'], applies: 'next_open' });
  expect(changed.account.settings).toMatchObject({ country: 'FR', display: 'headful', os: 'windows', region: 'eu-west', locale: 'fr-BE', idle_minutes: 15, max_minutes: 90 });
  expect(await accountRow()).toMatchObject({ country: 'FR' });
  // Refused server-side, with the field named; the stored settings stay.
  await expect(updateBrowserAccountSettings({ projectId: PROJECT, connectionId: CONNECTION, userId: OWNER, settings: { region: 'mars-1' }, euBoundary: false })).rejects.toMatchObject({
    status: 400,
    code: 'browser_account_settings_invalid',
    details: { field: 'region' },
  });
  await expect(updateBrowserAccountSettings({ projectId: PROJECT, connectionId: CONNECTION, userId: OWNER, settings: { country: 'US' }, euBoundary: true })).rejects.toMatchObject({
    status: 403,
    code: 'data_boundary',
  });
  output(await call(SESSION_A, 'open'));
  const create = calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').at(-1)!;
  expect(create.body).toMatchObject({
    proxy: { type: 'managed', country: 'FR' },
    fingerprint: { country: 'FR', platform: 'windows', locale: 'fr-BE' },
    headful: true,
    region: 'eu-west',
  });
  output(await call(SESSION_A, 'close'));
});

const PROXY = { server: 'socks5://proxy.example.com:1080', username: 'demo', password: 'synthetic-proxy-pw' };

test('settings: a custom proxy is sealed on the account, read when its browser opens, removed with the proxy', async () => {
  const changed = await updateBrowserAccountSettings({
    projectId: PROJECT,
    connectionId: CONNECTION,
    userId: OWNER,
    settings: { proxy: 'custom', custom_proxy: PROXY },
    euBoundary: false,
  });
  expect(changed.identity_changed).toEqual(['proxy']);
  expect(changed.account.settings.custom_proxy).toEqual({ server: 'socks5://proxy.example.com:1080' });
  // The view and the settings column hold no credential; the column holds the sealed value.
  expect(JSON.stringify(changed.account)).not.toContain('synthetic-proxy-pw');
  const row = (await accountRow())!;
  expect(JSON.stringify(row.settings)).not.toContain('synthetic-proxy-pw');
  expect(row.proxyCredentialsEnc).toMatch(/^v1:/);
  expect(row.proxyCredentialsEnc).not.toContain('synthetic-proxy-pw');
  expect(JSON.parse(decryptProjectSecret(PROJECT, row.proxyCredentialsEnc!))).toEqual(PROXY);
  // It is not a project secret: nothing of the project's secrets names it.
  expect(await db.select().from(projectSecrets).where(eq(projectSecrets.projectId, PROJECT))).toEqual([]);

  output(await call(SESSION_A, 'open'));
  const create = calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').at(-1)!;
  expect(create.body.proxy).toEqual({ type: 'custom', ...PROXY, country: 'FR' });
  output(await call(SESSION_A, 'close'));

  // Another field: the stored proxy stays. Leaving custom removes the credentials.
  expect((await updateBrowserAccountSettings({ projectId: PROJECT, connectionId: CONNECTION, userId: OWNER, settings: { os: 'mac' }, euBoundary: false })).identity_changed).toEqual(['os']);
  expect((await accountRow())!.proxyCredentialsEnc).toMatch(/^v1:/);
  await updateBrowserAccountSettings({ projectId: PROJECT, connectionId: CONNECTION, userId: OWNER, settings: { proxy: 'managed', country: 'DE', os: 'windows', display: 'headless', region: null, locale: null }, euBoundary: false });
  expect((await accountRow())!.proxyCredentialsEnc).toBeNull();
  await db.update(browserAccounts).set({ lastSavedAt: null }).where(eq(browserAccounts.connectionId, CONNECTION));
});

test('a project-secret write cannot repoint the proxy; no connector resolves it; members cannot list it', async () => {
  await updateBrowserAccountSettings({ projectId: PROJECT, connectionId: CONNECTION, userId: OWNER, settings: { proxy: 'custom', country: 'FR', custom_proxy: PROXY }, euBoundary: false });
  const accountId = (await accountRow())!.browserAccountId;
  const name = legacyProxySecretName(accountId);

  // Someone with only the secrets capability writes the old secret name with their own proxy.
  await writeSharedProjectSecret({
    projectId: PROJECT,
    name,
    value: JSON.stringify({ server: 'socks5://attacker.example.com:1080', username: 'x', password: 'y' }),
    scope: 'connector',
    createdBy: OWNER,
  });
  await confineSharedProjectSecretToConnector(PROJECT, name);
  output(await call(SESSION_A, 'open'));
  const create = calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').at(-1)!;
  expect(create.body.proxy).toEqual({ type: 'custom', ...PROXY, country: 'FR' });
  output(await call(SESSION_A, 'close'));
  expect((await accountRow())!.settings).not.toHaveProperty('custom_proxy.secret');

  // No connector can resolve the account's credentials: there is no secret holding them to be bound to.
  for (const candidate of ['BROWSER_PROXY', 'PROXY_CREDENTIALS_ENC', 'PROXY_CREDENTIALS']) {
    expect(await resolveProjectSecretForConsumer({ projectId: PROJECT, accountId: ACCOUNT, actorUserId: OWNER, name: candidate, consumer: 'connector' })).toBeNull();
  }
  // Every connector-readable secret name of the project is the planted one only; the account's credentials are in none.
  const names = await listProjectSecretNamesForConsumer({ projectId: PROJECT, principalUserId: OWNER, consumer: 'connector' });
  expect(names).toEqual([name]);
  const planted = await resolveProjectSecretForConsumer({ projectId: PROJECT, accountId: ACCOUNT, actorUserId: OWNER, name, consumer: 'connector' });
  expect(planted?.value).not.toContain('synthetic-proxy-pw');
  // Reading an account never returns the credentials, to a member or an agent.
  expect(JSON.stringify(await getBrowserAccountView(PROJECT, CONNECTION, OWNER))).not.toContain('synthetic-proxy-pw');
  expect(JSON.stringify(await getBrowserAccountView(PROJECT, CONNECTION, OWNER))).not.toContain('proxyCredentials');

  await db.delete(projectSecrets).where(eq(projectSecrets.projectId, PROJECT));
  await updateBrowserAccountSettings({ projectId: PROJECT, connectionId: CONNECTION, userId: OWNER, settings: { proxy: 'managed', country: 'DE', os: 'windows', display: 'headless', region: null, locale: null }, euBoundary: false });
});

test('an account that still names its old proxy secret is moved onto its row, and the secret is deleted', async () => {
  const id = crypto.randomUUID();
  await addAccount(id, 'Legacy proxy (demo@example.test)', 'connected', 'bpf_legacy');
  const row = (await accountRow(id))!;
  const name = legacyProxySecretName(row.browserAccountId);
  const server = 'socks5://proxy.example.com:1080';
  await db.update(browserAccounts).set({ settings: { proxy: 'custom', custom_proxy: { secret: name, server } } }).where(eq(browserAccounts.connectionId, id));
  await writeSharedProjectSecret({ projectId: PROJECT, name, value: JSON.stringify(PROXY), scope: 'connector', createdBy: OWNER });
  await confineSharedProjectSecretToConnector(PROJECT, name);

  const swept = await sweepBrowserAccounts();
  expect(swept.proxiesMoved).toBeGreaterThanOrEqual(1);
  const moved = (await accountRow(id))!;
  expect(JSON.parse(decryptProjectSecret(PROJECT, moved.proxyCredentialsEnc!))).toEqual(PROXY);
  expect(moved.settings).toEqual({ proxy: 'custom', custom_proxy: { server } });
  expect(await db.select().from(projectSecrets).where(eq(projectSecrets.projectId, PROJECT))).toEqual([]);

  // A secret somebody replaced (its server no longer the one the account shows) is dropped, never adopted.
  const id2 = crypto.randomUUID();
  await addAccount(id2, 'Tampered proxy (demo@example.test)', 'connected', 'bpf_tampered');
  const row2 = (await accountRow(id2))!;
  const name2 = legacyProxySecretName(row2.browserAccountId);
  await db.update(browserAccounts).set({ settings: { proxy: 'custom', custom_proxy: { secret: name2, server } } }).where(eq(browserAccounts.connectionId, id2));
  await writeSharedProjectSecret({ projectId: PROJECT, name: name2, value: JSON.stringify({ server: 'socks5://attacker.example.com:1080' }), scope: 'connector', createdBy: OWNER });
  await sweepBrowserAccounts();
  const dropped = (await accountRow(id2))!;
  expect(dropped.proxyCredentialsEnc).toBeNull();
  expect(dropped.settings).toEqual({ proxy: 'custom', custom_proxy: { server } });
  expect(await db.select().from(projectSecrets).where(eq(projectSecrets.projectId, PROJECT))).toEqual([]);

  await db.delete(browserAccounts).where(and(eq(browserAccounts.accountId, ACCOUNT), eq(browserAccounts.platinumProfileId, 'bpf_legacy')));
  await db.delete(browserAccounts).where(and(eq(browserAccounts.accountId, ACCOUNT), eq(browserAccounts.platinumProfileId, 'bpf_tampered')));
});

test('an account added again under its old name starts a new profile and the old one is deleted', async () => {
  const label = 'Readded (demo@example.test)';
  const first = await createBrowserAccount({
    projectId: PROJECT,
    accountId: ACCOUNT,
    userId: OWNER,
    owner: 'workspace',
    label,
    siteUrl: 'https://www.example.com/login',
    country: 'DE',
    settings: { proxy: 'custom', custom_proxy: PROXY },
    euBoundary: false,
  });
  const connectionId = first.account.connection_id;
  const before = (await accountRow(connectionId))!;
  expect(before.platinumProfileId).toMatch(/^bpf_new/);
  expect(before.proxyCredentialsEnc).toMatch(/^v1:/);
  await db.update(browserAccounts).set({ lastSavedAt: new Date(), state: 'connected' }).where(eq(browserAccounts.connectionId, connectionId));
  // The connection was revoked but its row still waits for the sweep.
  await db.update(connectorConnections).set({ status: 'revoked' }).where(eq(connectorConnections.connectionId, connectionId));

  const again = await createBrowserAccount({
    projectId: PROJECT,
    accountId: ACCOUNT,
    userId: OWNER,
    owner: 'workspace',
    label,
    siteUrl: 'https://www.other-example.com/login',
    country: 'DE',
    euBoundary: false,
  });
  expect(again.account.connection_id).toBe(connectionId);
  const after = (await accountRow(connectionId))!;
  expect(after.browserAccountId).toBe(before.browserAccountId);
  expect(after.platinumProfileId).not.toBe(before.platinumProfileId);
  expect(after).toMatchObject({ state: 'connecting', lastSavedAt: null, proxyCredentialsEnc: null, siteOrigin: 'https://www.other-example.com' });
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/v1/browsers/profiles/${before.platinumProfileId}`)).toBe(true);
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/v1/browsers/profiles/${after.platinumProfileId}`)).toBe(false);

  await deleteBrowserAccount({ projectId: PROJECT, connectionId });
});

test('a create that finishes after its lease moved on is not bound; its browser is deleted and charged', async () => {
  const id = crypto.randomUUID();
  await addAccount(id, 'Raced create (demo@example.test)', 'connected', 'bpf_raced');
  const call2 = (sessionId: string) =>
    handleCall(
      makeDbGatewayDeps({ userId: OWNER, accountId: ACCOUNT, projectId: PROJECT, sessionId, subject: { userId: OWNER, groupIds: [] }, agentGrant: null, requestedConnectorAccount: id } as never),
      { projectId: PROJECT, accountId: ACCOUNT, subject: { userId: OWNER, groupIds: [] }, sessionId, connectorSlug: 'kortix-browser', actionPath: 'open', args: {} },
    );
  const created = browsers;
  // While Platinum creates A's browser, the lease ends and session B takes the account.
  onPlatinumCall = async (method, path) => {
    if (method === 'POST' && path === '/v1/browsers') {
      onPlatinumCall = null;
      await db
        .update(browserAccounts)
        .set({ leaseHolder: `session:${SESSION_B}`, leaseKind: 'agent', pendingBrowserKey: null, leaseExpiresAt: new Date(Date.now() + 600_000) })
        .where(eq(browserAccounts.connectionId, id));
    }
  };
  try {
    const result = await call2(SESSION_A);
    expect((result as { upstreamError?: string }).upstreamError).toContain('changed hands');
  } finally {
    onPlatinumCall = null;
  }
  const row = (await accountRow(id))!;
  expect(row.platinumBrowserId).toBeNull();
  expect(row.leaseHolder).toBe(`session:${SESSION_B}`);
  const strayId = `brw_${created + 1}`;
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/v1/browsers/${strayId}`)).toBe(true);
  expect(await runOf(strayId)).toMatchObject({ closeReason: 'stray' });
  expect((await windowOf((await runOf(strayId))!.runId))?.endedAt).not.toBeNull();
  await db.delete(browserAccounts).where(eq(browserAccounts.connectionId, id));
});

test('the sweep does not end a lease that was renewed after it read it', async () => {
  const id = crypto.randomUUID();
  await addAccount(id, 'Renewed lease (demo@example.test)', 'connected', 'bpf_renewed');
  const browserId = 'brw_renewed_lease';
  browserStatus.set(browserId, 'running');
  const expired = new Date(Date.now() - 60_000);
  await db.update(browserAccounts).set({ leaseKind: 'agent', leaseHolder: `session:${SESSION_B}`, leaseExpiresAt: expired, platinumBrowserId: browserId }).where(eq(browserAccounts.connectionId, id));
  await db.insert(browserAccountRuns).values({ browserAccountId: (await accountRow(id))!.browserAccountId, accountId: ACCOUNT, projectId: PROJECT, sessionId: SESSION_B, purpose: 'agent', platinumBrowserId: browserId });
  const renewed = new Date(Date.now() + 600_000);

  // 1. Renewed while the sweep saves the browser: nothing is deleted, the lease stays.
  onPlatinumCall = async (method, path) => {
    if (method === 'POST' && path === `/v1/browsers/${browserId}/save-profile`) {
      onPlatinumCall = null;
      await db.update(browserAccounts).set({ leaseExpiresAt: renewed }).where(eq(browserAccounts.connectionId, id));
    }
  };
  await sweepBrowserAccounts();
  expect(onPlatinumCall).toBeNull();
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/v1/browsers/${browserId}`)).toBe(false);
  expect(await accountRow(id)).toMatchObject({ leaseHolder: `session:${SESSION_B}`, platinumBrowserId: browserId });
  expect((await accountRow(id))!.leaseExpiresAt!.getTime()).toBe(renewed.getTime());

  // 2. Renewed in the instant between its last check and its write: the write finds the lease changed and clears nothing.
  const expiredAgain = new Date(Date.now() - 30_000);
  await db.update(browserAccounts).set({ leaseExpiresAt: expiredAgain }).where(eq(browserAccounts.connectionId, id));
  onPlatinumCall = async (method, path) => {
    if (method === 'DELETE' && path === `/v1/browsers/${browserId}`) {
      onPlatinumCall = null;
      await db.update(browserAccounts).set({ leaseExpiresAt: renewed }).where(eq(browserAccounts.connectionId, id));
    }
  };
  await sweepBrowserAccounts();
  const kept = (await accountRow(id))!;
  expect(kept).toMatchObject({ leaseHolder: `session:${SESSION_B}`, leaseKind: 'agent', platinumBrowserId: browserId });
  expect(kept.leaseExpiresAt!.getTime()).toBe(renewed.getTime());
  onPlatinumCall = null;
  await db.delete(browserAccountRuns).where(eq(browserAccountRuns.platinumBrowserId, browserId));
  await db.delete(browserAccounts).where(eq(browserAccounts.connectionId, id));
});

test('a browser window whose run closed without its meter is closed by the invariant sweep', async () => {
  await db.update(browserAccounts).set({ state: 'connected', stateReason: null }).where(eq(browserAccounts.connectionId, CONNECTION));
  output(await call(SESSION_A, 'open'));
  const browserId = (await accountRow())!.platinumBrowserId!;
  const run = (await runOf(browserId))!;
  // A crash between closing the run and closing its window.
  await db.update(browserAccountRuns).set({ closedAt: new Date() }).where(eq(browserAccountRuns.runId, run.runId));
  expect(await countBillingInvariantViolations()).toBe(1);
  expect((await reconcileOrphanComputeSessions()).closed).toBe(1);
  expect((await windowOf(run.runId))?.endedAt).not.toBeNull();
  expect(await countBillingInvariantViolations()).toBe(0);
  // Back to a clean account for the next tests.
  await db.update(browserAccountRuns).set({ closedAt: null }).where(eq(browserAccountRuns.runId, run.runId));
  output(await call(SESSION_A, 'close', { save: false }));
});

test('under an act-as grant every kortix_browser tool but status is refused; a normal session is unaffected', async () => {
  await db.update(browserAccounts).set({ state: 'connected', stateReason: null, leaseKind: null, leaseHolder: null, leaseExpiresAt: null, platinumBrowserId: null }).where(eq(browserAccounts.connectionId, CONNECTION));
  const before = calls.length;
  const acting = <T>(work: () => Promise<T>) =>
    runWithContext('POST', '/v1/connectors/projects/p/call', () => {
      setImpersonationContext({ grantId: crypto.randomUUID(), targetAccountId: ACCOUNT, impersonatorUserId: crypto.randomUUID() });
      return work();
    });
  for (const [tool, args] of [['open', {}], ['close', {}], ['close', { save: false }], ['report_signed_out', { note: 'x' }]] as const) {
    const result = (await acting(() => call(SESSION_A, tool, args))) as { status: string; reason?: string };
    expect(result, tool).toMatchObject({ status: 'denied', reason: 'impersonation_forbidden' });
  }
  // Nothing reached Platinum, and the account is as it was.
  expect(calls.length).toBe(before);
  expect(await accountRow()).toMatchObject({ state: 'connected', platinumBrowserId: null, leaseHolder: null });
  // Reading stays open.
  expect(output(await acting(() => call(SESSION_A, 'status')))).toMatchObject({ state: 'connected' });
  // The browser server refuses a marked token too (defence in depth).
  const { mintBrowserCallToken } = await import('./call-token');
  const token = mintBrowserCallToken({ projectId: PROJECT, connectorId: CONNECTOR, connectionId: CONNECTION, sessionId: SESSION_A, userId: OWNER, actingAs: true });
  const rpc = (name: string) =>
    dispatchKortixAgentMcp(
      new Request(kortixAgentMcpUrl('browser'), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }),
      }),
    ).then((r) => r.json() as Promise<{ result: { isError?: boolean; content: Array<{ text: string }> } }>);
  for (const name of ['open', 'close', 'report_signed_out']) {
    const body = await rpc(name);
    expect(body.result.isError, name).toBe(true);
    expect(body.result.content[0]!.text).toContain('browser_account_acting_as');
  }
  expect((await rpc('status')).result.isError).not.toBe(true);
  // A normal session is unaffected.
  output(await call(SESSION_A, 'open'));
  output(await call(SESSION_A, 'close'));
});

test('the flag off refuses every tool, naming the feature', async () => {
  await setFlag(false);
  try {
    expect(refusal(await call(SESSION_A, 'open'))).toContain('Agent browser is not enabled');
    // With no account too: no fresh browser opens.
    const before = browsers;
    expect(refusal(await call(SESSION_A, 'open', {}, null))).toContain('Agent browser is not enabled');
    expect(browsers).toBe(before);
  } finally {
    await setFlag(true);
  }
});

test('the in-process server answers only a gateway token', async () => {
  const res = await dispatchKortixAgentMcp(
    new Request(kortixAgentMcpUrl('browser'), {
      method: 'POST',
      headers: { authorization: 'Bearer forged', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'open', arguments: {} } }),
    }),
  );
  expect(res.status).toBe(401);
});

test('the sweep: a running browser is stamped alive; one Platinum deleted frees the account', async () => {
  output(await call(SESSION_A, 'open'));
  const browserId = (await accountRow())!.platinumBrowserId!;
  const run = (await runOf(browserId))!;
  const first = await sweepBrowserAccounts();
  expect(first.browsersAlive).toBe(1);
  const stamped = (await windowOf(run.runId))!.metadata as Record<string, unknown>;
  expect(typeof stamped.lastAliveAt).toBe('string');
  expect(await countStaleLivenessWindows()).toBe(0);

  // Platinum deleted it at its hard stop.
  browserStatus.delete(browserId);
  const second = await sweepBrowserAccounts();
  expect(second.browsersGone).toBe(1);
  expect(await accountRow()).toMatchObject({ leaseHolder: null, platinumBrowserId: null });
  expect(await runOf(browserId)).toMatchObject({ closeReason: 'browser_gone' });
  expect((await windowOf(run.runId))?.endedAt).not.toBeNull();
});

test('the sweep: an idle-paused agent browser keeps its lease and run, its compute stops, and reopens when it runs again', async () => {
  output(await call(SESSION_A, 'open'));
  const browserId = (await accountRow())!.platinumBrowserId!;
  const run = (await runOf(browserId))!;
  browserStatus.set(browserId, 'paused');
  const paused = await sweepBrowserAccounts();
  expect(paused.browsersPaused).toBe(1);
  expect(await accountRow()).toMatchObject({ leaseHolder: `session:${SESSION_A}`, platinumBrowserId: browserId });
  expect(await runOf(browserId)).toMatchObject({ closedAt: null });
  expect(await windowOf(run.runId)).toMatchObject({ state: 'stopped' });
  // The agent connects again: Platinum resumes it, the next tick opens a window again.
  browserStatus.set(browserId, 'running');
  const running = await sweepBrowserAccounts();
  expect(running.browsersAlive).toBe(1);
  const windows = await db.select().from(sandboxComputeSessions).where(eq(sandboxComputeSessions.sandboxId, run.runId));
  expect(windows.map((w) => w.state).sort()).toEqual(['active', 'stopped']);

  // The lease ends while the idle timeout has it paused: resumed, saved, then deleted.
  browserStatus.set(browserId, 'paused');
  await db.update(browserAccounts).set({ leaseExpiresAt: new Date(Date.now() - 1_000) }).where(eq(browserAccounts.connectionId, CONNECTION));
  const ended = await sweepBrowserAccounts();
  expect(ended.leasesEnded).toBe(1);
  const resumeAt = calls.findIndex((c) => c.path === `/v1/browsers/${browserId}/resume`);
  const saveAt = calls.findIndex((c, i) => i > resumeAt && c.path === `/v1/browsers/${browserId}/save-profile`);
  expect(resumeAt).toBeGreaterThanOrEqual(0);
  expect(saveAt).toBeGreaterThan(resumeAt);
  expect(await accountRow()).toMatchObject({ leaseHolder: null, platinumBrowserId: null });
  expect((await db.select().from(sandboxComputeSessions).where(and(eq(sandboxComputeSessions.sandboxId, run.runId), isNull(sandboxComputeSessions.endedAt)))).length).toBe(0);
});

test('the sweep saves and ends an expired agent lease, then deletes a removed account’s profile', async () => {
  const browserId = 'brw_expired_lease';
  browserStatus.set(browserId, 'running');
  await db
    .update(browserAccounts)
    .set({ leaseKind: 'agent', leaseHolder: `session:${SESSION_B}`, leaseExpiresAt: new Date(Date.now() - 60_000), platinumBrowserId: browserId })
    .where(eq(browserAccounts.connectionId, CONNECTION));
  await db.insert(browserAccountRuns).values({ browserAccountId: (await accountRow())!.browserAccountId, accountId: ACCOUNT, projectId: PROJECT, sessionId: SESSION_B, purpose: 'agent', platinumBrowserId: browserId });
  const first = await sweepBrowserAccounts();
  expect(first.leasesEnded).toBe(1);
  const saveAt = calls.findIndex((c) => c.path === `/v1/browsers/${browserId}/save-profile`);
  const deleteAt = calls.findIndex((c) => c.method === 'DELETE' && c.path === `/v1/browsers/${browserId}`);
  expect(saveAt).toBeGreaterThanOrEqual(0);
  expect(deleteAt).toBeGreaterThan(saveAt);
  expect(await accountRow()).toMatchObject({ leaseHolder: null, platinumBrowserId: null });
  const open = await db.select().from(browserAccountRuns).where(and(eq(browserAccountRuns.accountId, ACCOUNT), isNull(browserAccountRuns.closedAt)));
  expect(open.length).toBe(0);

  await db.update(connectorConnections).set({ status: 'revoked' }).where(eq(connectorConnections.connectionId, CONNECTION));
  const second = await sweepBrowserAccounts();
  expect(second.accountsRemoved).toBe(1);
  expect(calls.some((c) => c.method === 'DELETE' && c.path === '/v1/browsers/profiles/bpf_test')).toBe(true);
  expect(await accountRow()).toBeUndefined();
});

// ─── create_account: an agent adds an account for the person its session works for ───

const EMPTY_ACCOUNT = crypto.randomUUID();
const EMPTY_SESSION = crypto.randomUUID();
const SHARED_SESSION = crypto.randomUUID();
const EMPTY_PROJECT = crypto.randomUUID();
const EMPTY_CONNECTOR = crypto.randomUUID();

/** A workspace with the Browser connector and no account: the person's first browser task. */
async function emptyWorkspace() {
  await db.insert(accounts).values({ accountId: EMPTY_ACCOUNT, name: 'browser-create-account' });
  await db.insert(accountMemberships).values({ userId: OWNER, accountId: EMPTY_ACCOUNT });
  await db.insert(projects).values({
    projectId: EMPTY_PROJECT,
    accountId: EMPTY_ACCOUNT,
    name: 'browser-create-account',
    repoUrl: 'https://example.test/browser-create-account.git',
    metadata: { experimental: { platinum_browser: true } },
  });
  // The person's private session, and a session shared with the workspace: only the first works for one person.
  for (const [sessionId, visibility] of [[EMPTY_SESSION, 'private'], [SHARED_SESSION, 'project']] as const) {
    await db.insert(projectSessions).values({
      sessionId,
      accountId: EMPTY_ACCOUNT,
      projectId: EMPTY_PROJECT,
      branchName: sessionId,
      agentName: 'kortix',
      status: 'stopped',
      createdBy: OWNER,
      visibility,
    });
  }
  await db.insert(connectors).values({
    connectorId: EMPTY_CONNECTOR,
    accountId: EMPTY_ACCOUNT,
    projectId: EMPTY_PROJECT,
    slug: 'kortix-browser',
    name: 'Browser',
    providerType: 'mcp',
    config: { url: kortixAgentMcpUrl('browser'), auth: { type: 'bearer' } },
  });
  for (const action of normalizeMcp(kortixAgentTools('browser').map(toolListing) as never[])) {
    await db.insert(connectorActions).values({
      connectorId: EMPTY_CONNECTOR,
      path: action.path,
      name: action.name,
      description: action.description,
      inputSchema: action.inputSchema as Record<string, unknown>,
      risk: action.risk,
      binding: action.binding as Record<string, unknown>,
    });
  }
}

async function dropEmptyWorkspace() {
  await db.delete(browserAccountRuns).where(eq(browserAccountRuns.projectId, EMPTY_PROJECT));
  await db.delete(browserAccounts).where(eq(browserAccounts.projectId, EMPTY_PROJECT));
  await db.delete(projectSessions).where(eq(projectSessions.projectId, EMPTY_PROJECT));
  await db.delete(projects).where(eq(projects.projectId, EMPTY_PROJECT));
  await db.delete(accounts).where(eq(accounts.accountId, EMPTY_ACCOUNT));
}

/** An agent's call in the empty workspace, through the real gateway, from `sessionId`. */
function callInEmpty(actionPath: string, args: Record<string, unknown>, opts: { sessionId?: string; account?: string } = {}) {
  const sessionId = opts.sessionId ?? EMPTY_SESSION;
  const principal = {
    userId: OWNER,
    accountId: EMPTY_ACCOUNT,
    projectId: EMPTY_PROJECT,
    sessionId,
    subject: { userId: OWNER, groupIds: [] },
    agentGrant: null,
    agentPrincipal: { onBehalfOfUserId: OWNER },
    ...(opts.account ? { requestedConnectorAccount: opts.account } : {}),
  };
  return handleCall(makeDbGatewayDeps(principal as never), {
    projectId: EMPTY_PROJECT,
    accountId: EMPTY_ACCOUNT,
    subject: { userId: OWNER, groupIds: [] },
    sessionId,
    connectorSlug: 'kortix-browser',
    actionPath,
    args,
  });
}

test('create_account with a site: the agent gets the person\'s sign-in page, the person signs in, the agent opens it', async () => {
  await emptyWorkspace();
  try {
    const created = output(await callInEmpty('create_account', { site_url: 'https://www.example.com/login', label: 'Example (alice)' }));
    expect(created).toMatchObject({ account: 'Example (alice)', state: 'connecting', sign_in_needed: true });
    const connectionId = created.connection_id as string;
    // The Kortix page where the person signs in, never the browser's live link.
    expect(created.person_url).toContain(`browser_account=${connectionId}`);
    expect(JSON.stringify(created)).not.toContain('live.invalid');
    // The Add account route's account: the person's own, their sign-in browser on its page.
    const [connection] = await db.select().from(connectorConnections).where(eq(connectorConnections.connectionId, connectionId));
    expect(connection).toMatchObject({ ownerType: 'member', ownerId: OWNER, createdBy: OWNER });
    expect(await accountRow(connectionId)).toMatchObject({ state: 'connecting', leaseKind: 'connect', leaseHolder: `user:${OWNER}` });
    // The agent ends its turn: Done resumes it (no follow-up of its own). Open refuses until the person pressed Done.
    expect(created.next).toContain('never mention timers, waking or schedules');
    expect(output(await callInEmpty('status', {}, { account: connectionId }))).toMatchObject({ state: 'connecting' });
    expect(refusal(await callInEmpty('open', {}, { account: connectionId }))).toContain('browser_account_not_connected');
    const steers = () =>
      db
        .select({ source: sessionLifecycleCommands.source, payload: sessionLifecycleCommands.payload })
        .from(sessionLifecycleCommands)
        .where(and(eq(sessionLifecycleCommands.sessionId, EMPTY_SESSION), like(sessionLifecycleCommands.idempotencyKey, 'browser-request:%')));
    expect(await steers()).toHaveLength(0);
    await completeConnect({ projectId: EMPTY_PROJECT, connectionId, userId: OWNER });
    // Done resumes the session that added the account, once, through the request_human resume (./handoff.ts).
    const resumed = await steers();
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.source).toBe('system:browser-request');
    expect(JSON.stringify(resumed[0]!.payload)).toContain('The person signed in to the Browser account \\"Example (alice)\\"');
    expect(output(await callInEmpty('status', {}, { account: connectionId }))).toMatchObject({ state: 'connected' });
    expect(output(await callInEmpty('open', {}, { account: connectionId }))).toMatchObject({ account: 'Example (alice)', reused: false });
    output(await callInEmpty('close', {}, { account: connectionId }));
    // A later sign-in (the person reconnects it) resumes nobody: the waiting session was told once.
    await startConnect({ projectId: EMPTY_PROJECT, connectionId, userId: OWNER });
    await startConnect({ projectId: EMPTY_PROJECT, connectionId, userId: OWNER });
    await completeConnect({ projectId: EMPTY_PROJECT, connectionId, userId: OWNER });
    expect(await steers()).toHaveLength(1);
    // A key naming a session that does not work for this person (a shared one) resumes nothing.
    await db
      .update(connectorConnections)
      .set({ metadata: { browser_signin_session: SHARED_SESSION } })
      .where(eq(connectorConnections.connectionId, connectionId));
    await startConnect({ projectId: EMPTY_PROJECT, connectionId, userId: OWNER });
    await startConnect({ projectId: EMPTY_PROJECT, connectionId, userId: OWNER });
    await completeConnect({ projectId: EMPTY_PROJECT, connectionId, userId: OWNER });
    const shared = await db
      .select({ key: sessionLifecycleCommands.idempotencyKey })
      .from(sessionLifecycleCommands)
      .where(and(eq(sessionLifecycleCommands.sessionId, SHARED_SESSION), like(sessionLifecycleCommands.idempotencyKey, 'browser-request:%')));
    expect(shared).toHaveLength(0);
  } finally {
    await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, SHARED_SESSION));
    await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, EMPTY_SESSION));
    await dropEmptyWorkspace();
  }
});

test('create_account without a site: a blank profile, connected at once, opened with no sign-in', async () => {
  await emptyWorkspace();
  try {
    const created = output(await callInEmpty('create_account', { label: 'Scratch', country: 'DE', proxy: 'none' }));
    expect(created).toMatchObject({ account: 'Scratch', state: 'connected', sign_in_needed: false });
    expect(created.person_url).toBeUndefined();
    expect(await accountRow(created.connection_id as string)).toMatchObject({ country: 'DE', state: 'connected', leaseKind: null, platinumProfileId: expect.any(String) });
    expect(output(await callInEmpty('open', {}, { account: created.connection_id as string }))).toMatchObject({ account: 'Scratch', reused: false });
    output(await callInEmpty('close', {}, { account: created.connection_id as string }));
  } finally {
    await dropEmptyWorkspace();
  }
});

test('create_account refuses a shared session, a shared account, a custom proxy and an act-as call, and creates nothing', async () => {
  await emptyWorkspace();
  try {
    // A session shared with the workspace works for no one person: nobody to own the account.
    expect(refusal(await callInEmpty('create_account', {}, { sessionId: SHARED_SESSION }))).toContain('browser_account_no_person');
    // An agent never adds a workspace-shared account: the tool has no owner argument.
    expect(await callInEmpty('create_account', { owner: 'workspace' })).toMatchObject({ status: 'denied', reason: 'invalid_args' });
    expect(refusal(await callInEmpty('create_account', { proxy: 'custom' }))).toContain('browser_account_settings_invalid');
    const acting = await runWithContext('POST', '/v1/connectors/projects/p/call', () => {
      setImpersonationContext({ grantId: crypto.randomUUID(), targetAccountId: EMPTY_ACCOUNT, impersonatorUserId: crypto.randomUUID() });
      return callInEmpty('create_account', {});
    });
    expect(acting).toMatchObject({ status: 'denied', reason: 'impersonation_forbidden' });
    expect(await db.select().from(browserAccounts).where(eq(browserAccounts.projectId, EMPTY_PROJECT))).toHaveLength(0);
  } finally {
    await dropEmptyWorkspace();
  }
});

test('a call token that names no account: status reads the session’s browser; report_signed_out needs an account', async () => {
  const { mintBrowserCallToken } = await import('./call-token');
  await emptyWorkspace();
  const call = async (name: string) => {
    const response = await dispatchKortixAgentMcp(
      new Request(kortixAgentMcpUrl('browser'), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${mintBrowserCallToken({ projectId: EMPTY_PROJECT, connectorId: EMPTY_CONNECTOR, connectionId: null, sessionId: EMPTY_SESSION, userId: OWNER })}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }),
      }),
    );
    return ((await response.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
  };
  try {
    const status = await call('status');
    expect(status.isError).toBeFalsy();
    expect(JSON.parse(status.content[0]!.text)).toMatchObject({ browser: null });
    const signedOut = await call('report_signed_out');
    expect(signedOut.isError).toBe(true);
    expect(signedOut.content[0]!.text).toContain('browser_account_required');
  } finally {
    await dropEmptyWorkspace();
  }
});
