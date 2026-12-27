/**
 * Real-Postgres contract for the session browser (flag `platinum_browser`,
 * ./session.ts) on a Kortix-managed deployment (billing on). Only Platinum is
 * fake (`setPlatinumBrowsersFetchForTests`); the rows, the compute meter, the
 * wallet and the sweep are real.
 *
 * Proves: the flag off answers `local` and asks Platinum nothing; with
 * `kortix_v2_ux` on, an agent whose capability list leaves out `browser` answers
 * `local` (`agent_off`) and asks Platinum nothing; the first
 * launch creates one restricted-CDP browser with no profile, the workspace
 * defaults (the datacenter network, headless, idle and longest-run timeouts)
 * and opens a `browser` compute window on the session; the next launch reuses
 * it with a fresh CDP URL; a session nobody watches stays headless even when the
 * workspace picks headful; a cold start answers `session_browser_starting` and the
 * next launch picks up the same create (same Idempotency-Key); `close` deletes
 * the browser and closes its run and window with Platinum's proxy bytes; the
 * window costs what a sandbox of the same size costs; an empty wallet gets the
 * 402 a session start answers before Platinum is asked; a session that holds a
 * Browser account gets that account's browser; the sweep deletes the browser of
 * a session whose box stopped, closes one Platinum paused (idle), and deletes a
 * tagged browser no open run owns. Cold start: a person's prompt that asks for a
 * website prewarms the browser; a launch that finds that create in flight waits
 * for it instead of answering `starting`; opening an account parks the session's
 * own browser (its CDP clients cut off) and closing it returns to that browser;
 * `open` with network `residential` gets the managed exit; a starting browser
 * shows when it began.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';

Object.assign(process.env, {
  KORTIX_BILLING_INTERNAL_ENABLED: 'true',
  STRIPE_SECRET_KEY: 'sk_test_session_browser',
  STRIPE_WEBHOOK_SECRET: 'whsec_session_browser',
  KORTIX_URL: 'http://127.0.0.1:1',
  PLATINUM_API_KEY: 'pt_test_session_browser',
  PLATINUM_API_URL: 'https://platinum.invalid',
  KORTIX_PLATINUM_US_REGION: 'us-east',
});
process.env.API_KEY_SECRET ||= 'session-browser-test-secret-0123456789abcdef';

const { agentConnectorAccess, agentProfiles, browserAccountRuns, browserAccounts, connectorActions, connectorConnections, connectors, creditAccounts, creditLedger, projectSessions, sandboxComputeSessions, sessionSandboxes } =
  await import('@kortix/db');
const { and, eq, isNull, sql } = await import('drizzle-orm');
const { db } = await import('../../../shared/db');
const fixtures = await import('../../../__tests__/helpers/integration-fixtures');
const { invalidateAccountBilling } = await import('../../../billing/services/billing-cache');
const { checkBillingAdmission } = await import('../../../billing/services/billing-gate');
const { calculateComputeCost, endComputeSession, startComputeSession } = await import('../../../billing/services/compute-metering');
const { kortixAgentMcpUrl } = await import('../host');
const { kortixAgentTools, toolListing } = await import('../catalog');
const { normalizeMcp } = await import('../../normalize');
const { handleCall } = await import('../../gateway');
const { makeDbGatewayDeps } = await import('../../db-deps-gateway');
const { setPlatinumBrowsersFetchForTests, setPlatinumSleepForTests } = await import('./platinum');
const { sandboxOwnershipMarker } = await import('../../../platform/sandbox-ownership');
const { closeForCaller, openForCaller } = await import('./accounts');
const { BROWSER_SPEC } = await import('./usage');
const {
  closeOwnSessionBrowser,
  closeSessionBrowser,
  launchSessionBrowser,
  openOwnSessionBrowser,
  parkOwnSessionBrowser,
  prewarmSessionBrowser,
  sessionBrowserLiveLink,
  sessionBrowserView,
  sweepSessionBrowsers,
  takeOverSessionBrowser,
} = await import('./session');

const USER = crypto.randomUUID();
const ON = { experimental: { platinum_browser: true } };
const ON_HEADFUL = { ...ON, browser_defaults: { country: 'US', settings: { display: 'headful' } } };

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown>;
  key: string | null;
}
const calls: Call[] = [];
let n = 0;
let slowStarts = 0;
const byKey = new Map<string, string>();
const status = new Map<string, string>();
const tags = new Map<string, Record<string, string>>();
const created = new Map<string, Record<string, unknown>>();
/** A browser's files: what pages downloaded, and what was put in for a page to upload. `filesApi` false: a Platinum without the files API. */
const downloadsOf = new Map<string, Map<string, Uint8Array>>();
const uploadsOf = new Map<string, Map<string, Uint8Array>>();
let filesApi = true;
/** Browsers whose GET answers captcha auto; captcha reads seen; a browser GET held until its captcha read arrives. */
const captchaAuto = new Set<string>();
const captchaReads = new Set<string>();
let holdBrowserReads = false;
let captchaReadWhileBrowserHeld = false;
/** A browser's captcha report per read (wait_captcha): the latest challenge as Platinum lists it. */
const captchaScript = new Map<string, () => { status: string; created_at: string; settled_at?: string }>();
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

setPlatinumBrowsersFetchForTests(async (url, init) => {
  const method = init?.method ?? 'GET';
  const u = new URL(url);
  const path = u.pathname;
  const raw = init?.body instanceof Uint8Array ? init.body : null;
  const body = init?.body && !raw ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
  const key = (init?.headers as Record<string, string> | undefined)?.['Idempotency-Key'] ?? null;
  calls.push({ method, path, body, key });
  const browserId = /^\/v1\/browsers\/(brw_[^/]+)/.exec(path)?.[1];
  const file = /\/(downloads|uploads)(?:\/([^/]+))?$/.exec(path);
  if (browserId && file) {
    if (!filesApi) return Response.json({ error: 'not found' }, { status: 404 });
    const [, kind, name] = file;
    const listed = (files: Map<string, Uint8Array>) =>
      [...files].map(([n, b]) => ({ name: n, size: b.length, sha256: sha256(b), mime: 'application/octet-stream', created_at: '2026-12-06T12:00:00Z' }));
    if (kind === 'uploads' && method === 'POST') {
      const n = u.searchParams.get('name')!;
      const files = uploadsOf.get(browserId) ?? new Map<string, Uint8Array>();
      files.set(n, raw!);
      uploadsOf.set(browserId, files);
      return Response.json({ ...listed(files).find((f) => f.name === n), path: `/var/lib/pt-browser-files/uploads/${n}` }, { status: 201 });
    }
    const files = downloadsOf.get(browserId) ?? new Map<string, Uint8Array>();
    if (kind === 'downloads' && method === 'GET' && !name) return Response.json({ downloads: listed(files), running: [] });
    if (kind === 'downloads' && method === 'GET') {
      const bytes = files.get(decodeURIComponent(name!));
      return bytes ? new Response(bytes.slice()) : Response.json({ error: 'no such file in this browser', code: 'file_not_found' }, { status: 404 });
    }
  }
  if (method === 'GET' && browserId && path.endsWith('/captcha')) {
    captchaReads.add(browserId);
    const scripted = captchaScript.get(browserId)?.();
    if (scripted) return Response.json({ totals: { solved: scripted.status === 'solved' ? 1 : 0 }, solves: [{ type: 'recaptcha_v2', ...scripted }] });
    return Response.json({ totals: { solved: 1 }, solves: [{ type: 'recaptcha_v2', status: 'solved', created_at: '2026-12-07T05:00:00Z' }] });
  }
  if (method === 'GET' && browserId && path === `/v1/browsers/${browserId}` && holdBrowserReads) {
    for (let i = 0; i < 40 && !captchaReads.has(browserId); i++) await Bun.sleep(50);
    captchaReadWhileBrowserHeld = captchaReads.has(browserId);
  }
  if (method === 'POST' && path === '/v1/browsers') {
    let id = key ? byKey.get(key) : undefined;
    if (!id) {
      n += 1;
      id = `brw_s${n}`;
      if (key) byKey.set(key, id);
      tags.set(id, body.metadata as Record<string, string>);
      created.set(id, body);
      status.set(id, 'starting');
    }
    if (slowStarts > 0) {
      slowStarts -= 1;
      return Response.json({ error: 'A create with this Idempotency-Key is still running', code: 'in_progress' }, { status: 409 });
    }
    status.set(id, 'running');
    return Response.json(
      { id, status: 'running', headful: body.headful === true, sandbox_id: `sbx_${id.slice(4)}`, cdp_url: `wss://cdp.invalid/${id}?t=create` },
      { status: 201 },
    );
  }
  if (method === 'GET' && path === '/v1/browsers') {
    const want = [...u.searchParams].filter(([k]) => k.startsWith('metadata[')).map(([k, v]) => [k.slice(9, -1), v] as const);
    const rows = [...tags]
      .filter(([, m]) => want.every(([k, v]) => m[k] === v))
      .map(([id, metadata]) => ({ id, status: status.get(id) ?? 'deleted', metadata, created_at: '2026-01-01T00:00:00Z' }));
    return Response.json({ rows, total: rows.length });
  }
  if (method === 'POST' && browserId && path.endsWith('/cdp-url')) return Response.json({ cdp_url: `wss://cdp.invalid/${browserId}?t=fresh`, expires_at: '2026-12-05T13:00:00Z' });
  if (method === 'POST' && browserId && path.endsWith('/save-profile')) return Response.json({ cookie_count: 2, origins: ['https://www.example.com'] });
  if (method === 'POST' && browserId && path.endsWith('/live-url')) return Response.json({ id: 'lvl_1', url: `https://live.invalid/#${browserId}-${body.mode}`, expires_at: '2026-12-05T13:00:00Z' });
  if (method === 'GET' && browserId) {
    const s = status.get(browserId);
    if (!s) return Response.json({ error: 'not found', code: 'not_found' }, { status: 404 });
    const c = created.get(browserId) ?? {};
    return Response.json({ id: browserId, status: s, headful: c.headful === true, proxy: c.proxy ?? null, mode: c.mode ?? null, sandbox_id: `sbx_${browserId.slice(4)}`, usage: { running_seconds: 600, residential_bytes: 2_097_152 }, handoff: null, ...(captchaAuto.has(browserId) ? { captcha: { solve: 'auto', max_solves: 25 } } : {}) });
  }
  if (method === 'DELETE' && browserId) {
    status.set(browserId, 'deleted');
    return Response.json({ id: browserId, status: 'deleted' });
  }
  return Response.json({ error: `unexpected ${method} ${path}` }, { status: 500 });
});

let project: import('../../../__tests__/helpers/integration-fixtures').SeededProject;
/** A workspace with `kortix_v2_ux` on: per-agent capability lists apply. Same account as `project`. */
let botProject: import('../../../__tests__/helpers/integration-fixtures').SeededProject;
const BOT_ON = { experimental: { platinum_browser: true, kortix_v2_ux: true } };
let attended: string;
let unattended: string;

async function seedBox(sessionId: string, boxStatus: 'active' | 'stopped') {
  await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId, accountId: project.account_id, projectId: project.project_id, provider: 'platinum', status: boxStatus });
}

function launch(sessionId: string, metadata: unknown = ON, mayUseAccount = async (_connectionId: string) => true) {
  return launchSessionBrowser({ projectId: project.project_id, accountId: project.account_id, sessionId, userId: USER, projectMetadata: metadata, mayUseAccount });
}

async function openRun(sessionId: string) {
  const [run] = await db
    .select()
    .from(browserAccountRuns)
    .where(and(eq(browserAccountRuns.sessionId, sessionId), eq(browserAccountRuns.purpose, 'session'), isNull(browserAccountRuns.closedAt)));
  return run ?? null;
}

async function balance(): Promise<number> {
  const [row] = await db.select({ balance: creditAccounts.balance }).from(creditAccounts).where(eq(creditAccounts.accountId, project.account_id));
  return Number(row!.balance);
}

beforeAll(async () => {
  project = await fixtures.seedProject(`session-browser-${crypto.randomUUID().slice(0, 8)}`, { metadata: ON });
  await db.insert(creditAccounts).values({ accountId: project.account_id, tier: 'free', balance: '10', nonExpiringCredits: '10' });
  attended = await fixtures.seedSession(project, USER);
  unattended = await fixtures.seedSession(project, USER);
  await db.update(projectSessions).set({ origin: 'trigger', initiatorType: 'trigger' }).where(eq(projectSessions.sessionId, unattended));
  await seedBox(attended, 'active');
  await seedBox(unattended, 'active');
  botProject = await fixtures.seedProject(`session-browser-bot-${crypto.randomUUID().slice(0, 8)}`, { accountId: project.account_id, metadata: BOT_ON });
});

afterAll(async () => {
  setPlatinumBrowsersFetchForTests(null);
  await db.delete(sandboxComputeSessions).where(eq(sandboxComputeSessions.accountId, project.account_id));
  await db.delete(browserAccountRuns).where(eq(browserAccountRuns.accountId, project.account_id));
  await db.delete(browserAccounts).where(eq(browserAccounts.accountId, project.account_id));
  await db.delete(sessionSandboxes).where(eq(sessionSandboxes.accountId, project.account_id));
  await db.delete(creditLedger).where(eq(creditLedger.accountId, project.account_id));
  await db.delete(creditAccounts).where(eq(creditAccounts.accountId, project.account_id));
  await fixtures.removeSeeded([botProject, project]);
});

test('flag off: the in-sandbox Chromium, and Platinum is never asked', async () => {
  const before = calls.length;
  expect(await launch(attended, { experimental: { platinum_browser: false } })).toMatchObject({ kind: 'local', reason: 'flag_off' });
  expect(calls.length).toBe(before);
  expect(await openRun(attended)).toBeNull();
});

test('kortix_v2_ux on: an agent whose capability list leaves out browser gets the in-sandbox Chromium, and Platinum is never asked', async () => {
  const sessionId = await fixtures.seedSession(botProject, USER);
  const [session] = await db.select({ agentName: projectSessions.agentName }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
  await db.insert(agentProfiles).values({ projectId: botProject.project_id, agentName: session!.agentName, capabilities: ['vault'] });
  const before = calls.length;
  const answer = await launchSessionBrowser({ projectId: botProject.project_id, accountId: botProject.account_id, sessionId, userId: USER, projectMetadata: BOT_ON, mayUseAccount: async () => true });
  expect(answer).toMatchObject({ kind: 'local', reason: 'agent_off' });
  expect(calls.length).toBe(before);
  expect(await openRun(sessionId)).toBeNull();
});

test('first launch: one restricted browser with the workspace defaults, metered as a browser on the session', async () => {
  const answer = await launch(attended);
  expect(answer).toMatchObject({ kind: 'cloud', browser: 'session', account: null, headful: false, cdp_url: 'wss://cdp.invalid/brw_s1?t=create' });
  const create = calls.find((c) => c.method === 'POST' && c.path === '/v1/browsers')!;
  expect(create.body).toMatchObject({
    cdp_access: 'restricted',
    headful: false,
    mode: 'auto',
    fingerprint: { country: 'US' },
    idle_timeout_minutes: 10,
    max_duration_minutes: 240,
    on_expire: 'delete',
    metadata: { kortix_purpose: 'session', kortix_session: attended, 'kortix.managed': await sandboxOwnershipMarker() },
  });
  expect(create.body.profile_id).toBeUndefined();
  // No network asked: Platinum picks it per site (mode auto), so no proxy is sent.
  expect(create.body.proxy).toBeUndefined();
  const run = await openRun(attended);
  expect(run).toMatchObject({ purpose: 'session', browserAccountId: null, platinumBrowserId: 'brw_s1', platinumSandboxId: 'sbx_s1', userId: USER });
  expect(create.key).toBe(`kortix-session-browser-${run!.runId}`);
  const [window] = await db.select().from(sandboxComputeSessions).where(eq(sandboxComputeSessions.sandboxId, run!.runId));
  expect(window).toMatchObject({ workloadType: 'browser', sessionId: attended, state: 'active', cpuCores: 2, memoryGb: 2, diskGb: 10 });
});

test('the next launch reuses the browser with a fresh CDP URL', async () => {
  const creates = calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').length;
  expect(await launch(attended)).toMatchObject({ kind: 'cloud', cdp_url: 'wss://cdp.invalid/brw_s1?t=fresh' });
  expect(calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').length).toBe(creates);
  expect(await sessionBrowserView({ projectId: project.project_id, sessionId: attended, projectMetadata: ON })).toMatchObject({
    kind: 'session',
    state: 'running',
    headful: false,
    country: 'US',
    proxy: 'auto',
    starting: null,
  });
});

test('a session nobody watches stays headless even when the workspace picks headful', async () => {
  expect(await launch(unattended, ON_HEADFUL)).toMatchObject({ kind: 'cloud', headful: false });
  expect(created.get('brw_s2')).toMatchObject({ headful: false });
});

test('a cold start: `starting`, then the next launch picks up the same create', async () => {
  const sessionId = await fixtures.seedSession(project, USER);
  await seedBox(sessionId, 'active');
  slowStarts = 1;
  setPlatinumSleepForTests(async () => {});
  // The create is still running when the launch's wait is over: "Starting… (~N s)", and nothing recorded.
  const first = await launch(sessionId).catch((e) => e);
  setPlatinumSleepForTests(null);
  expect(first).toMatchObject({ status: 409, code: 'session_browser_starting' });
  expect(first.message).toMatch(/^Starting the Agent browser… \(~\d+ s\)/);
  const pending = await openRun(sessionId);
  expect(pending).toMatchObject({ platinumBrowserId: null });
  const second = await launch(sessionId);
  expect(second).toMatchObject({ kind: 'cloud', browser: 'session' });
  const keys = calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers' && c.key?.endsWith(pending!.runId));
  expect(keys).toHaveLength(2);
  expect((await openRun(sessionId))!.runId).toBe(pending!.runId);
});

test('no region in the defaults: the browser runs next to the session boxes; a region the defaults name wins', async () => {
  const lastCreate = () => calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').at(-1)!;
  const us = { experimental: { platinum_browser: true, us_region: true } };
  const inUs = await fixtures.seedSession(project, USER);
  await seedBox(inUs, 'active');
  await launch(inUs, us);
  expect(lastCreate().body).toMatchObject({ region: 'us-east', mode: 'auto' });
  const pinned = await fixtures.seedSession(project, USER);
  await seedBox(pinned, 'active');
  await launch(pinned, { ...us, browser_defaults: { country: 'US', settings: { region: 'eu-west' } } });
  expect(lastCreate().body).toMatchObject({ region: 'eu-west' });
  for (const sessionId of [inUs, pinned]) {
    const run = await openRun(sessionId);
    await closeSessionBrowser({ projectId: project.project_id, sessionId, userId: USER, runId: run!.runId });
  }
});

test('agent-browser close deletes the browser and closes its run and window with the proxy bytes', async () => {
  const run = (await openRun(attended))!;
  expect(await closeSessionBrowser({ projectId: project.project_id, sessionId: attended, userId: USER, runId: run.runId })).toEqual({ closed: true });
  expect(status.get('brw_s1')).toBe('deleted');
  const [closed] = await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.runId, run.runId));
  expect(closed).toMatchObject({ closeReason: 'closed', proxyBytes: 2_097_152 });
  const [window] = await db.select().from(sandboxComputeSessions).where(eq(sandboxComputeSessions.sandboxId, run.runId));
  expect(window!.state).not.toBe('active');
  // Another session's run is not this session's to close.
  const other = (await openRun(unattended))!;
  expect(await closeSessionBrowser({ projectId: project.project_id, sessionId: attended, userId: USER, runId: other.runId })).toEqual({ closed: false });
});

/** The Browser connector in the workspace, and the agent's call through the real gateway naming no account (no `--account`). */
async function browserConnector(session: string) {
  const connectorId = crypto.randomUUID();
  await db.insert(connectors).values({
    connectorId,
    accountId: project.account_id,
    projectId: project.project_id,
    slug: 'kortix-browser',
    name: 'Browser',
    providerType: 'mcp',
    config: { url: kortixAgentMcpUrl('browser'), auth: { type: 'bearer' } },
  });
  for (const action of normalizeMcp(kortixAgentTools('browser').map(toolListing) as never[])) {
    await db.insert(connectorActions).values({
      connectorId,
      path: action.path,
      name: action.name,
      description: action.description,
      inputSchema: action.inputSchema as Record<string, unknown>,
      risk: action.risk,
      binding: action.binding as Record<string, unknown>,
    });
  }
  const agent = (actionPath: string, args: Record<string, unknown> = {}) =>
    handleCall(
      makeDbGatewayDeps({ userId: USER, accountId: project.account_id, projectId: project.project_id, sessionId: session, subject: { userId: USER, groupIds: [] }, agentGrant: null } as never),
      { projectId: project.project_id, accountId: project.account_id, subject: { userId: USER, groupIds: [] }, sessionId: session, connectorSlug: 'kortix-browser', actionPath, args },
    );
  return { agent, remove: () => db.delete(connectors).where(eq(connectors.connectorId, connectorId)) };
}

/** A tool refusal: the in-process server answers MCP `isError`, which the gateway reports as `upstreamError`. */
const refusal = (result: unknown): string => (result as { upstreamError?: string }).upstreamError ?? `not refused: ${JSON.stringify(result)}`;

test('the Browser connector with no account: open is the session’s own fresh browser, the panel shows it, agent-browser drives it, close deletes it', async () => {
  const session = await fixtures.seedSession(project, USER);
  await seedBox(session, 'active');
  const { agent, remove } = await browserConnector(session);
  const creates = () => calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').length;
  try {
    const before = creates();
    const opened = (await agent('open')) as { status: string; risk: string; output: Record<string, unknown> };
    // No account reaches no one's identity: the gateway runs it as a read, so no workspace asks first.
    expect(opened).toMatchObject({ status: 'ok', risk: 'read' });
    // No CDP URL at all: agent-browser in the session drives this browser, so the answer carries no credential.
    expect(opened.output).toMatchObject({ browser: 'fresh', signed_in: 'no: a fresh browser with no saved login' });
    expect(opened.output).not.toHaveProperty('caller_only');
    expect(JSON.stringify(opened.output)).not.toContain('wss://');
    expect(creates()).toBe(before + 1);
    const run = (await openRun(session))!;
    expect(run).toMatchObject({ purpose: 'session', browserAccountId: null, userId: USER });
    const create = calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').at(-1)!;
    expect(create.body).toMatchObject({ cdp_access: 'restricted', metadata: { kortix_purpose: 'session', kortix_session: session } });
    expect(create.body.profile_id).toBeUndefined();

    // The session's Cloud browser panel shows this browser, live.
    const person = { projectId: project.project_id, sessionId: session, mayUseAccount: async () => true };
    expect(await sessionBrowserView({ ...person, projectMetadata: ON })).toMatchObject({ kind: 'session', state: 'running', account: null });
    expect((await sessionBrowserLiveLink({ ...person, mode: 'view' })).url).toBe(`https://live.invalid/#${run.platinumBrowserId}-view`);
    // agent-browser in the session launches into the same browser; open again returns it too. No second create.
    expect(await launch(session)).toMatchObject({ kind: 'cloud', browser: 'session', run_id: run.runId });
    expect(await agent('open')).toMatchObject({ status: 'ok' });
    expect(creates()).toBe(before + 1);

    expect(await agent('close')).toMatchObject({ status: 'ok', output: { closed: true } });
    // The run closes before the answer; Platinum's delete follows it.
    expect(await openRun(session)).toBeNull();
    for (let i = 0; i < 50 && status.get(run.platinumBrowserId!) !== 'deleted'; i++) await new Promise((r) => setTimeout(r, 20));
    expect(status.get(run.platinumBrowserId!)).toBe('deleted');
  } finally {
    await remove();
  }
});

test('files: upload_file puts a workspace file into the session’s browser for agent-browser upload; downloads lists and returns what its pages downloaded', async () => {
  const session = await fixtures.seedSession(project, USER);
  await seedBox(session, 'active');
  const { agent, remove } = await browserConnector(session);
  const csv = new TextEncoder().encode('region,revenue\nSüd,"987,001.00"\n');
  try {
    // No browser yet: nothing to put a file in.
    expect(refusal(await agent('upload_file', { name: 'report.csv', attachments: [Buffer.from(csv).toString('base64')] }))).toContain('session_browser_none');
    await agent('open');
    const run = (await openRun(session))!;
    const browserId = run.platinumBrowserId!;

    // --attach fills attachments with the file's base64; Platinum gets the exact bytes and answers its path in the browser.
    const put = (await agent('upload_file', { name: 'report.csv', attachments: [Buffer.from(csv).toString('base64')] })) as { status: string; output: Record<string, unknown> };
    expect(put).toMatchObject({ status: 'ok', risk: 'read' });
    expect(put.output).toMatchObject({ name: 'report.csv', size: csv.length, sha256: sha256(csv), path: '/var/lib/pt-browser-files/uploads/report.csv' });
    expect(put.output.next).toBe('agent-browser upload <file input> /var/lib/pt-browser-files/uploads/report.csv');
    expect(uploadsOf.get(browserId)?.get('report.csv')).toEqual(csv);
    expect(refusal(await agent('upload_file', { name: 'report.csv' }))).toContain('browser_file_required');
    expect(await agent('upload_file', { attachments: ['AA=='] })).toMatchObject({ status: 'denied', reason: 'invalid_args' });

    // A page's download stays in the browser: listed with its size and sha256, then returned whole.
    expect((await agent('downloads')) as unknown).toMatchObject({ status: 'ok', output: { downloads: [], running: [] } });
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0xff, 0x00]);
    downloadsOf.set(browserId, new Map([['INV-1.pdf', pdf]]));
    const listed = (await agent('downloads')) as { output: { downloads: unknown[]; next: string } };
    expect(listed.output.downloads).toEqual([expect.objectContaining({ name: 'INV-1.pdf', size: pdf.length, sha256: sha256(pdf) })]);
    expect(listed.output.next).toContain('base64 -d > /workspace/<name>');
    const got = (await agent('downloads', { name: 'INV-1.pdf' })) as { output: { content_base64: string; sha256: string } };
    expect(new Uint8Array(Buffer.from(got.output.content_base64, 'base64'))).toEqual(pdf);
    expect(got.output.sha256).toBe(sha256(pdf));
    expect(refusal(await agent('downloads', { name: 'nope.pdf' }))).toContain('browser_file_not_found');
    // Too large to come back inside the answer: refused from the listing, the bytes never read.
    // 20 MB comes back whole, once: the text names it, structuredContent holds the bytes.
    const twenty = new Uint8Array(20 * 2 ** 20).fill(7);
    downloadsOf.get(browserId)!.set('twenty.bin', twenty);
    const big20 = (await agent('downloads', { name: 'twenty.bin' })) as { output: { content_base64: string } };
    expect(Buffer.from(big20.output.content_base64, 'base64').length).toBe(twenty.length);
    downloadsOf.get(browserId)!.set('big.bin', new Uint8Array(40 * 2 ** 20 + 1));
    const reads = calls.filter((c) => c.path.endsWith('/downloads/big.bin')).length;
    expect(refusal(await agent('downloads', { name: 'big.bin' }))).toContain('browser_file_too_large');
    expect(calls.filter((c) => c.path.endsWith('/downloads/big.bin')).length).toBe(reads);

    // A Platinum without the files API: the agent is told to use curl or the person, not a raw 404.
    filesApi = false;
    expect(refusal(await agent('downloads'))).toContain('browser_files_unavailable');
    expect(refusal(await agent('upload_file', { name: 'report.csv', attachments: ['AA=='] }))).toContain('browser_files_unavailable');
  } finally {
    filesApi = true;
    await agent('close');
    await remove();
  }
});

test('wait_captcha: answers once the browser has solved the captcha on the page, so the agent submits after the solve, never during it', async () => {
  const session = await fixtures.seedSession(project, USER);
  await seedBox(session, 'active');
  const { agent, remove } = await browserConnector(session);
  try {
    expect((await agent('wait_captcha')) as unknown).toMatchObject({ status: 'ok', output: { browser: null } });
    await agent('open');
    const browserId = (await openRun(session))!.platinumBrowserId!;
    captchaAuto.add(browserId);
    // Platinum is solving it: pending for the first reads, then solved.
    const since = new Date().toISOString();
    let reads = 0;
    captchaScript.set(browserId, () => (++reads < 3 ? { status: 'pending', created_at: since } : { status: 'solved', created_at: since, settled_at: new Date().toISOString() }));
    const waited = (await agent('wait_captcha', { timeout_seconds: 20 })) as { status: string; risk: string; output: Record<string, unknown> };
    expect(waited).toMatchObject({ status: 'ok', risk: 'read' });
    expect(waited.output).toMatchObject({ captcha: 'auto', captcha_state: 'solved', captcha_last: { status: 'solved' } });
    expect(waited.output.next).toContain('submit now');
    expect(reads).toBe(3);
    expect(Number(waited.output.waited_seconds)).toBeGreaterThanOrEqual(1.5);
    // status names the same state while it solves.
    captchaScript.set(browserId, () => ({ status: 'pending', created_at: new Date().toISOString() }));
    expect(((await agent('status')) as { output: Record<string, unknown> }).output).toMatchObject({ captcha: 'auto', captcha_state: 'solving' });
    // A browser without captcha solving: nothing to wait for, the person is asked.
    captchaAuto.delete(browserId);
    const off = (await agent('wait_captcha')) as { output: Record<string, unknown> };
    expect(off.output).toMatchObject({ captcha: 'off' });
    expect(String(off.output.captcha_note)).toContain('request_human');
  } finally {
    await agent('close');
    await remove();
  }
});

test('a session browser open 10 minutes costs what a sandbox of its size costs for 10 minutes', async () => {
  await launch(attended);
  const run = (await openRun(attended))!;
  const back = new Date(Date.now() - 10 * 60_000).toISOString();
  await db.update(sandboxComputeSessions).set({ startedAt: back, lastBilledAt: back }).where(and(eq(sandboxComputeSessions.sandboxId, run.runId), sql`${sandboxComputeSessions.endedAt} IS NULL`));
  const sandboxId = crypto.randomUUID();
  await startComputeSession({ sandboxId, accountId: project.account_id, sessionId: attended, actorUserId: USER, provider: 'platinum', spec: BROWSER_SPEC, workloadType: 'session' });
  await db.update(sandboxComputeSessions).set({ startedAt: back, lastBilledAt: back }).where(eq(sandboxComputeSessions.sandboxId, sandboxId));
  const before = await balance();
  await closeSessionBrowser({ projectId: project.project_id, sessionId: attended, userId: USER, runId: run.runId });
  await endComputeSession(sandboxId);
  const [browserWindow] = await db.select().from(sandboxComputeSessions).where(eq(sandboxComputeSessions.sandboxId, run.runId));
  const [sandboxWindow] = await db.select().from(sandboxComputeSessions).where(eq(sandboxComputeSessions.sandboxId, sandboxId));
  expect(Number(browserWindow!.costUsd)).toBeCloseTo(calculateComputeCost(BROWSER_SPEC, 600), 3);
  expect(Number(browserWindow!.costUsd)).toBeCloseTo(Number(sandboxWindow!.costUsd), 4);
  expect(before - (await balance())).toBeCloseTo(Number(browserWindow!.costUsd) + Number(sandboxWindow!.costUsd), 4);
});

test('the sweep: a stopped box deletes its browser, a paused (idle) browser goes, a stray tagged browser is deleted; a prewarmed browser whose box is not up yet stays', async () => {
  // Stopped box, its browser older than a create's deadline.
  await launch(attended);
  const live = (await openRun(attended))!;
  await db.update(browserAccountRuns).set({ openedAt: new Date(Date.now() - 4 * 60_000) }).where(eq(browserAccountRuns.runId, live.runId));
  await db.update(sessionSandboxes).set({ status: 'stopped' }).where(eq(sessionSandboxes.sessionId, attended));
  // A prewarm: the prompt started the browser before the session's box row exists.
  const early = await fixtures.seedSession(project, USER);
  expect(await prewarmSessionBrowser({ projectId: project.project_id, sessionId: early, accountId: project.account_id, userId: USER, projectMetadata: ON })).toBe('started');
  const prewarmed = (await openRun(early))!;
  // Idle: Platinum paused the unattended session's browser.
  const idle = (await openRun(unattended))!;
  status.set(idle.platinumBrowserId!, 'paused');
  // A stray of this environment: a session browser Platinum holds that no open run owns.
  const owner = await sandboxOwnershipMarker();
  tags.set('brw_stray', { kortix_purpose: 'session', kortix_run: crypto.randomUUID(), 'kortix.managed': owner });
  status.set('brw_stray', 'running');
  // Another environment's live session browser on the shared Platinum key: its run is not in this database.
  tags.set('brw_foreign', { kortix_purpose: 'session', kortix_run: crypto.randomUUID(), 'kortix.managed': `v2-${'f'.repeat(64)}` });
  status.set('brw_foreign', 'running');

  const result = await sweepSessionBrowsers();
  expect(result.errors).toBe(0);
  expect(status.get(live.platinumBrowserId!)).toBe('deleted');
  expect((await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.runId, live.runId)))[0]).toMatchObject({ closeReason: 'session_ended' });
  expect(status.get(idle.platinumBrowserId!)).toBe('deleted');
  expect((await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.runId, idle.runId)))[0]).toMatchObject({ closeReason: 'browser_paused' });
  expect(status.get('brw_stray')).toBe('deleted');
  expect(status.get('brw_foreign')).toBe('running');
  // The next sweep tick still leaves the other environment's live browser alone.
  await sweepSessionBrowsers();
  expect(status.get('brw_foreign')).toBe('running');
  expect(status.get(prewarmed.platinumBrowserId!)).toBe('running');
  expect((await openRun(early))!.runId).toBe(prewarmed.runId);
  await closeSessionBrowser({ projectId: project.project_id, sessionId: early, userId: USER, runId: prewarmed.runId });
  await db.update(sessionSandboxes).set({ status: 'active' }).where(eq(sessionSandboxes.sessionId, attended));
});

test('a session that holds a Browser account browses in that account’s browser', async () => {
  const connectorId = crypto.randomUUID();
  await db.insert(connectors).values({
    connectorId,
    accountId: project.account_id,
    projectId: project.project_id,
    slug: 'kortix-browser',
    name: 'Browser',
    providerType: 'mcp',
    config: { url: kortixAgentMcpUrl('browser'), auth: { type: 'bearer' } },
  });
  const connectionId = crypto.randomUUID();
  await db.insert(connectorConnections).values({
    connectionId,
    accountId: project.account_id,
    projectId: project.project_id,
    connectorId,
    label: 'Shop (demo@example.test)',
    status: 'active',
    ownerType: 'project',
    isDefault: true,
  });
  await db.insert(browserAccounts).values({
    connectionId,
    accountId: project.account_id,
    projectId: project.project_id,
    connectorId,
    siteOrigin: 'https://www.example.com',
    startUrl: 'https://www.example.com/login',
    country: 'DE',
    state: 'connected',
    platinumProfileId: 'bpf_shop',
    leaseKind: 'agent',
    leaseHolder: `session:${attended}`,
    leaseExpiresAt: new Date(Date.now() + 30 * 60_000),
  });
  // Held but not open: the launch never opens an account itself (only the connector's `open`, through the gateway, does).
  const creates = () => calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').length;
  const before = creates();
  expect(await launch(attended).catch((e) => e)).toMatchObject({ status: 409, code: 'session_browser_account_not_open' });
  expect(creates()).toBe(before);
  const opened = await openForCaller({ projectId: project.project_id, connectionId, caller: { sessionId: attended, userId: USER } });
  const create = calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').at(-1)!;
  expect(create.body).toMatchObject({ profile_id: 'bpf_shop', cdp_access: 'restricted', proxy: { type: 'managed', country: 'DE' } });
  const [lease] = await db.select({ end: browserAccounts.leaseExpiresAt }).from(browserAccounts).where(eq(browserAccounts.connectionId, connectionId));
  const answer = await launch(attended);
  expect(answer).toMatchObject({ kind: 'cloud', browser: 'account', account: 'Shop (demo@example.test)' });
  expect((answer as { cdp_url: string }).cdp_url).not.toBe(opened.cdp_url);
  expect(creates()).toBe(before + 1);
  // A session that may no longer use the account (its grant revoked): its own browser, never the account's.
  const revoked = await launch(attended, ON, async () => false);
  expect(revoked).toMatchObject({ kind: 'cloud', browser: 'session', account: null });
  // While the session holds the account's lease, agent-browser's close leaves its own browser parked; the connector's close deletes it.
  expect(await closeSessionBrowser({ projectId: project.project_id, sessionId: attended, userId: USER, runId: (revoked as { run_id: string }).run_id })).toEqual({ closed: false });
  expect(await closeOwnSessionBrowser({ sessionId: attended })).toEqual({ closed: true });
  // The launch does not extend the lease the connector granted.
  const [after] = await db.select({ end: browserAccounts.leaseExpiresAt }).from(browserAccounts).where(eq(browserAccounts.connectionId, connectionId));
  expect(after!.end!.getTime()).toBe(lease!.end!.getTime());
  // The own browser the revoked launch made was closed above: none is left.
  expect(await openRun(attended)).toBeNull();
  expect(await sessionBrowserView({ projectId: project.project_id, sessionId: attended, projectMetadata: ON })).toMatchObject({
    kind: 'account',
    account: 'Shop (demo@example.test)',
  });
  // A person who may not use the account sees no browser and gets no link, whatever they may do with the session.
  const asked: string[] = [];
  const callsBefore = calls.length;
  const nobody = async (id: string) => (asked.push(id), false);
  const owner = async (id: string) => id === connectionId;
  expect(await sessionBrowserView({ projectId: project.project_id, sessionId: attended, projectMetadata: ON, mayUseAccount: nobody })).toBeNull();
  const scope = { projectId: project.project_id, sessionId: attended, mayUseAccount: nobody };
  expect(await sessionBrowserLiveLink({ ...scope, mode: 'view' }).catch((e) => e)).toMatchObject({ status: 409, code: 'session_browser_none' });
  expect(await takeOverSessionBrowser(scope).catch((e) => e)).toMatchObject({ status: 409, code: 'session_browser_none' });
  expect(asked).toEqual([connectionId, connectionId, connectionId]);
  expect(calls.slice(callsBefore).some((c) => c.path.endsWith('/live-url') || c.path.endsWith('/handoff'))).toBe(false);
  expect(await sessionBrowserLiveLink({ projectId: project.project_id, sessionId: attended, mode: 'view', mayUseAccount: owner })).toMatchObject({ url: expect.stringContaining('-view') });
  // The session's agent given another Browser account only (`agent_connector_access`):
  // the lease it still holds is not its browser any more, for any tool.
  await db.update(projectSessions).set({ agentName: 'shopper' }).where(eq(projectSessions.sessionId, attended));
  const otherConnection = crypto.randomUUID();
  await db.insert(connectorConnections).values({
    connectionId: otherConnection, accountId: project.account_id, projectId: project.project_id, connectorId,
    label: 'Other shop', status: 'active', ownerType: 'project', isDefault: false,
  });
  await db.insert(agentConnectorAccess).values({ projectId: project.project_id, agentName: 'shopper', connectorId, connectionId: otherConnection, isDefault: true });
  expect((await sessionBrowserView({ projectId: project.project_id, sessionId: attended, projectMetadata: ON }))?.kind ?? null).not.toBe('account');
  // Given back: the account's browser is the session's again.
  await db.update(agentConnectorAccess).set({ connectionId }).where(eq(agentConnectorAccess.agentName, 'shopper'));
  expect(await sessionBrowserView({ projectId: project.project_id, sessionId: attended, projectMetadata: ON })).toMatchObject({ kind: 'account' });
  // The other accepted spelling of the Browser slug holds the same rows.
  await db.update(connectors).set({ slug: 'kortix_browser' }).where(eq(connectors.connectorId, connectorId));
  await db.update(agentConnectorAccess).set({ connectionId: otherConnection }).where(eq(agentConnectorAccess.agentName, 'shopper'));
  expect((await sessionBrowserView({ projectId: project.project_id, sessionId: attended, projectMetadata: ON }))?.kind ?? null).not.toBe('account');
  await db.update(connectors).set({ slug: 'kortix-browser' }).where(eq(connectors.connectorId, connectorId));
  // A session on the `default` placeholder runs the workspace's default agent: that agent's rows decide.
  const { loadProjectRow, resolveHandlerAgent } = await import('../../../projects/surface');
  const defaultAgent = await resolveHandlerAgent((await loadProjectRow(project.project_id)) as never, 'default');
  await db.insert(agentConnectorAccess).values({ projectId: project.project_id, agentName: defaultAgent, connectorId, connectionId: otherConnection, isDefault: true });
  await db.update(projectSessions).set({ agentName: 'default' }).where(eq(projectSessions.sessionId, attended));
  expect((await sessionBrowserView({ projectId: project.project_id, sessionId: attended, projectMetadata: ON }))?.kind ?? null).not.toBe('account');
  await db.delete(agentConnectorAccess).where(eq(agentConnectorAccess.agentName, defaultAgent));
  await db.delete(agentConnectorAccess).where(eq(agentConnectorAccess.agentName, 'shopper'));
});

const createCount = () => calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').length;

test('a prompt that asks for a website prewarms the session’s browser: the agent’s first launch finds it running, with no second create', async () => {
  const sessionId = await fixtures.seedSession(project, USER);
  await seedBox(sessionId, 'active');
  const input = { projectId: project.project_id, sessionId, accountId: project.account_id, userId: USER, projectMetadata: ON };
  const before = createCount();
  expect(await prewarmSessionBrowser(input)).toBe('started');
  expect(createCount()).toBe(before + 1);
  const run = (await openRun(sessionId))!;
  expect(run.platinumBrowserId).not.toBeNull();
  // A browser is already there: a second prompt prewarms nothing.
  expect(await prewarmSessionBrowser(input)).toBe('skipped');
  expect(await launch(sessionId)).toMatchObject({ kind: 'cloud', browser: 'session', run_id: run.runId, cdp_url: `wss://cdp.invalid/${run.platinumBrowserId}?t=fresh` });
  expect(createCount()).toBe(before + 1);
  await closeSessionBrowser({ projectId: project.project_id, sessionId, userId: USER, runId: run.runId });
});

test('a launch that finds another create in flight (a prewarm) waits for it and gets that browser, not `starting`', async () => {
  const sessionId = await fixtures.seedSession(project, USER);
  await seedBox(sessionId, 'active');
  // The prewarm's run, its create still running in Platinum.
  const [pending] = await db
    .insert(browserAccountRuns)
    .values({ browserAccountId: null, accountId: project.account_id, projectId: project.project_id, sessionId, userId: USER, purpose: 'session', platinumBrowserId: null })
    .returning();
  slowStarts = 1;
  let polls = 0;
  setPlatinumSleepForTests(async () => {
    polls += 1;
    if (polls !== 2) return;
    // The prewarm's create answers and records its browser.
    const id = byKey.get(`kortix-session-browser-${pending!.runId}`)!;
    status.set(id, 'running');
    await db.update(browserAccountRuns).set({ platinumBrowserId: id, platinumSandboxId: `sbx_${id.slice(4)}` }).where(eq(browserAccountRuns.runId, pending!.runId));
  });
  try {
    const answer = await launch(sessionId);
    expect(answer).toMatchObject({ kind: 'cloud', browser: 'session', run_id: pending!.runId });
    expect(polls).toBe(2);
  } finally {
    setPlatinumSleepForTests(null);
  }
  await closeSessionBrowser({ projectId: project.project_id, sessionId, userId: USER, runId: pending!.runId });
});

test('a starting browser shows when its start began, for the "Starting… (~N s)" countdown', async () => {
  const sessionId = await fixtures.seedSession(project, USER);
  const [pending] = await db
    .insert(browserAccountRuns)
    .values({ browserAccountId: null, accountId: project.account_id, projectId: project.project_id, sessionId, userId: USER, purpose: 'session', platinumBrowserId: null })
    .returning();
  expect(await sessionBrowserView({ projectId: project.project_id, sessionId, projectMetadata: ON })).toMatchObject({
    state: 'starting',
    starting: { since: pending!.openedAt.toISOString(), typical_seconds: 5 },
  });
  await db.update(browserAccountRuns).set({ closedAt: new Date(), closeReason: 'test' }).where(eq(browserAccountRuns.runId, pending!.runId));
});

test('status asks Platinum for the browser and its captcha report at once; a browser with captcha off drops the report', async () => {
  const runs: string[] = [];
  const sessionWith = async (browserId: string) => {
    const sessionId = await fixtures.seedSession(project, USER);
    status.set(browserId, 'running');
    const [run] = await db
      .insert(browserAccountRuns)
      .values({ browserAccountId: null, accountId: project.account_id, projectId: project.project_id, sessionId, userId: USER, purpose: 'session', platinumBrowserId: browserId })
      .returning();
    runs.push(run!.runId);
    return sessionId;
  };
  try {
    const auto = await sessionWith('brw_captcha_auto');
    captchaAuto.add('brw_captcha_auto');
    holdBrowserReads = true;
    const view = await sessionBrowserView({ projectId: project.project_id, sessionId: auto, projectMetadata: ON });
    holdBrowserReads = false;
    // The browser's read was held until its captcha report was asked for: both were in flight together.
    expect(captchaReadWhileBrowserHeld).toBe(true);
    expect(view).toMatchObject({ state: 'running', captcha: { mode: 'auto', solved: 1, last: { type: 'recaptcha_v2', status: 'solved' } } });

    const off = await sessionWith('brw_captcha_off');
    expect(await sessionBrowserView({ projectId: project.project_id, sessionId: off, projectMetadata: ON })).toMatchObject({
      state: 'running',
      captcha: { mode: 'off', solved: 0, last: null },
    });
  } finally {
    holdBrowserReads = false;
    for (const runId of runs) await db.update(browserAccountRuns).set({ closedAt: new Date(), closeReason: 'test' }).where(eq(browserAccountRuns.runId, runId));
  }
});

test('open with network residential: the managed exit in the workspace’s country; open again keeps it; direct replaces it', async () => {
  const sessionId = await fixtures.seedSession(project, USER);
  await seedBox(sessionId, 'active');
  const open = (network?: 'direct' | 'residential') => openOwnSessionBrowser({ projectId: project.project_id, sessionId, userId: USER, ...(network ? { network } : {}) });
  const lastCreate = () => calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').at(-1)!;
  const before = createCount();
  const residential = await open('residential');
  expect(lastCreate().body).toMatchObject({ proxy: { type: 'managed', country: 'US' } });
  expect(await open()).toMatchObject({ run_id: residential.run_id });
  expect(createCount()).toBe(before + 1);
  const direct = await open('direct');
  expect(createCount()).toBe(before + 2);
  expect(lastCreate().body.proxy).toBeUndefined();
  expect(direct.run_id).not.toBe(residential.run_id);
  const [replaced] = await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.runId, residential.run_id));
  expect(replaced).toMatchObject({ closeReason: 'network_changed' });
  expect(await closeOwnSessionBrowser({ sessionId })).toEqual({ closed: true });
});

test('opening an account parks the session’s own browser (its CDP clients cut off, not deleted); closing the account returns to it with no create', async () => {
  const sessionId = await fixtures.seedSession(project, USER);
  await seedBox(sessionId, 'active');
  const own = (await launch(sessionId)) as { run_id: string };
  const ownBrowser = (await openRun(sessionId))!.platinumBrowserId!;
  // The workspace's Browser connector (an earlier test added it).
  const [connector] = await db.select({ connectorId: connectors.connectorId }).from(connectors).where(and(eq(connectors.projectId, project.project_id), eq(connectors.slug, 'kortix-browser')));
  const connectorId = connector!.connectorId;
  const connectionId = crypto.randomUUID();
  await db.insert(connectorConnections).values({ connectionId, accountId: project.account_id, projectId: project.project_id, connectorId, label: 'Docs (park)', status: 'active', ownerType: 'project' });
  await db.insert(browserAccounts).values({
    connectionId,
    accountId: project.account_id,
    projectId: project.project_id,
    connectorId,
    siteOrigin: 'https://docs.example.com',
    startUrl: 'https://docs.example.com/login',
    country: 'US',
    state: 'connected',
    platinumProfileId: 'bpf_docs',
  });
  const caller = { sessionId, userId: USER };
  await openForCaller({ projectId: project.project_id, connectionId, caller });
  const before = calls.length;
  expect(await parkOwnSessionBrowser(sessionId)).toBe(true);
  expect(calls.slice(before)).toEqual([{ method: 'POST', path: `/v1/browsers/${ownBrowser}/cdp-url`, body: { ttl_seconds: 60, rotate: true }, key: null }]);
  expect(status.get(ownBrowser)).toBe('running');
  expect(await launch(sessionId)).toMatchObject({ kind: 'cloud', browser: 'account', account: 'Docs (park)' });
  // agent-browser, relaunching into the account, closes the browser it left: it stays parked.
  expect(await closeSessionBrowser({ projectId: project.project_id, sessionId, userId: USER, runId: own.run_id })).toEqual({ closed: false });
  expect(status.get(ownBrowser)).toBe('running');
  // Parked, not deleted: the run stays open while the account is in use.
  expect((await openRun(sessionId))!.runId).toBe(own.run_id);
  const accountBrowser = (await db.select({ id: browserAccounts.platinumBrowserId }).from(browserAccounts).where(eq(browserAccounts.connectionId, connectionId)))[0]!.id!;
  const beforeClose = calls.length;
  await closeForCaller({ projectId: project.project_id, connectionId, caller, save: true });
  // The account's browser cuts its CDP clients off before it goes, so agent-browser relaunches at once.
  const closing = calls.slice(beforeClose).map((c) => `${c.method} ${c.path}${c.body.rotate ? ' rotate' : ''}`);
  expect(closing.indexOf(`POST /v1/browsers/${accountBrowser}/cdp-url rotate`)).toBeLessThan(closing.indexOf(`DELETE /v1/browsers/${accountBrowser}`));
  expect(closing).toContain(`POST /v1/browsers/${accountBrowser}/cdp-url rotate`);
  const creates = createCount();
  expect(await launch(sessionId)).toMatchObject({ kind: 'cloud', browser: 'session', run_id: own.run_id, cdp_url: `wss://cdp.invalid/${ownBrowser}?t=fresh` });
  expect(createCount()).toBe(creates);
  await closeSessionBrowser({ projectId: project.project_id, sessionId, userId: USER, runId: own.run_id });
  await db.delete(browserAccounts).where(eq(browserAccounts.connectionId, connectionId));
  await db.delete(connectorConnections).where(eq(connectorConnections.connectionId, connectionId));
});

test('an empty wallet: the 402 a session start answers, before Platinum is asked', async () => {
  await db.update(creditAccounts).set({ balance: '0', nonExpiringCredits: '0', expiringCredits: '0' }).where(eq(creditAccounts.accountId, project.account_id));
  invalidateAccountBilling(project.account_id);
  const gate = await checkBillingAdmission(project.account_id);
  expect(gate.ok).toBe(false);
  const blocked = gate as Extract<typeof gate, { ok: false }>;
  const before = calls.length;
  const refused = await launch(unattended).catch((e) => e);
  expect(refused).toMatchObject({
    status: 402,
    code: blocked.reason,
    message: blocked.message,
    details: { balance: blocked.balance, billing_state: blocked.billingState, account_id: project.account_id },
  });
  expect(calls.length).toBe(before);
});
