/**
 * Real-Postgres contract for the agent asking for a person (`request_human`,
 * ./session.ts requestHumanHandoff, ./handoff.ts) and for CAPTCHA solving in
 * every Kortix browser (./captcha.ts). Only Platinum is fake; the rows, the
 * gateway, the prompt queue and the sweep are real.
 *
 * Proves: request_human through the gateway (no account, a read) starts one
 * Platinum handoff that holds the agent's input and keeps the request on the
 * session; asking again answers the same request; the panel shows it; Take over
 * drives within it (no second handoff); Done ends it and queues one steer for the
 * agent, on the same browser; a request whose handoff timed out is told at the
 * next sweep; refusals. CAPTCHA: every create asks Platinum for `auto` with its
 * per-browser cap; the connector's `status` says `auto` with Platinum's latest
 * challenge; a Platinum that refuses the field gets the same create without it,
 * remembered, and the browser reports `off`.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';

Object.assign(process.env, {
  KORTIX_BILLING_INTERNAL_ENABLED: 'true',
  STRIPE_SECRET_KEY: 'sk_test_browser_request',
  STRIPE_WEBHOOK_SECRET: 'whsec_browser_request',
  KORTIX_URL: 'http://127.0.0.1:1',
  PLATINUM_API_KEY: 'pt_test_browser_request',
  PLATINUM_API_URL: 'https://platinum.invalid',
});
process.env.API_KEY_SECRET ||= 'browser-request-test-secret-0123456789abcdef';

const { browserAccountRuns, connectorActions, connectors, creditAccounts, creditLedger, projectSessions, sandboxComputeSessions, sessionLifecycleCommands, sessionSandboxes } =
  await import('@kortix/db');
const { and, eq, isNull, like } = await import('drizzle-orm');
const { db } = await import('../../../shared/db');
const fixtures = await import('../../../__tests__/helpers/integration-fixtures');
const { kortixAgentMcpUrl } = await import('../host');
const { kortixAgentTools, toolListing } = await import('../catalog');
const { normalizeMcp } = await import('../../normalize');
const { handleCall } = await import('../../gateway');
const { makeDbGatewayDeps } = await import('../../db-deps-gateway');
const { resetCreateRefusalsForTests, setPlatinumBrowsersFetchForTests } = await import('./platinum');
const { launchSessionBrowser, releaseSessionBrowser, sessionBrowserLiveLink, sessionBrowserView, sweepSessionBrowsers, takeOverSessionBrowser } = await import('./session');

const USER = crypto.randomUUID();
const ON = { experimental: { platinum_browser: true } };

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown>;
}
const calls: Call[] = [];
let n = 0;
let h = 0;
const status = new Map<string, string>();
const created = new Map<string, Record<string, unknown>>();
const handoffs = new Map<string, { id: string; status: string; instructions: string; expires_at: string }>();
const solved = new Map<string, number>();
/** How Platinum answers a create that asks for `captcha`: accept it, or refuse it as an older Platinum does. */
let captchaAnswer: 'accept' | 'unknown_key' = 'accept';
/** A live link naming the handoff (`handoff_id`): its own link, or refused as an older Platinum does. */
let handoffLinkAnswer: 'accept' | 'unknown_key' = 'accept';
/** A handoff that asks for its link's mode: taken, or refused as a Platinum older than the field does. */
let handoffModeAnswer: 'accept' | 'unknown_key' = 'accept';
/** A create during Platinum's browser image setup after a release: 503 browser_template_unavailable. */
let createAnswer: 'ok' | 'template_setup' = 'ok';

setPlatinumBrowsersFetchForTests(async (url, init) => {
  const method = init?.method ?? 'GET';
  const path = new URL(url).pathname;
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
  calls.push({ method, path, body });
  const browserId = /^\/v1\/browsers\/(brw_[^/]+)/.exec(path)?.[1];
  if (method === 'POST' && path === '/v1/browsers') {
    if (createAnswer === 'template_setup') {
      return Response.json({ error: 'Browsers are being set up for this release (a few minutes). Try again in a minute.', code: 'browser_template_unavailable', retry_after_s: 60 }, { status: 503 });
    }
    if (body.captcha !== undefined && captchaAnswer === 'unknown_key') {
      return Response.json({ error: 'body: Unrecognized key: "captcha"', code: 'bad_request' }, { status: 400 });
    }
    n += 1;
    const id = `brw_r${n}`;
    created.set(id, body);
    status.set(id, 'running');
    return Response.json({ id, status: 'running', headful: false, sandbox_id: `sbx_r${n}`, cdp_url: `wss://cdp.invalid/${id}` }, { status: 201 });
  }
  if (method === 'GET' && path === '/v1/browsers') return Response.json({ rows: [], total: 0 });
  if (method === 'POST' && browserId && path.endsWith('/cdp-url')) return Response.json({ cdp_url: `wss://cdp.invalid/${browserId}?t=fresh`, expires_at: '2026-12-05T13:00:00Z' });
  if (method === 'POST' && browserId && path.endsWith('/resume')) {
    status.set(browserId, 'running');
    return Response.json({ id: browserId, status: 'running' });
  }
  if (method === 'POST' && browserId && path.endsWith('/live-url')) {
    if (body.handoff_id !== undefined && handoffLinkAnswer === 'unknown_key') {
      return Response.json({ error: 'body: Unrecognized key: "handoff_id"', code: 'bad_request' }, { status: 400 });
    }
    const own = body.handoff_id ? `-${body.handoff_id}` : '';
    return Response.json({ id: 'lvl_1', url: `https://live.invalid/#${browserId}-${body.mode}${own}`, expires_at: '2026-12-05T13:00:00Z' });
  }
  if (method === 'POST' && browserId && path.endsWith('/handoff')) {
    if (body.mode !== undefined && handoffModeAnswer === 'unknown_key') {
      return Response.json({ error: 'body: Unrecognized key: "mode"', code: 'bad_request' }, { status: 400 });
    }
    const active = handoffs.get(browserId);
    if (active?.status === 'active') return Response.json({ error: 'a handoff is already active', code: 'handoff_active' }, { status: 409 });
    h += 1;
    const id = `hnd_01JR${String(h).padStart(22, '0')}`;
    const expires = new Date(Date.now() + Number(body.timeout_seconds) * 1000).toISOString();
    handoffs.set(browserId, { id, status: 'active', instructions: String(body.instructions ?? ''), expires_at: expires });
    return Response.json({ id: 'lvl_h', url: `https://live.invalid/#${browserId}-handoff-${id}`, expires_at: expires, handoff: { id, status: 'active' } });
  }
  if (method === 'POST' && browserId && path.endsWith('/handoff/complete')) {
    const active = handoffs.get(browserId);
    if (!active || active.status !== 'active' || (body.handoff_id && body.handoff_id !== active.id)) {
      return Response.json({ error: 'no active handoff', code: 'no_active_handoff' }, { status: 409 });
    }
    active.status = 'done';
    return Response.json({ handoff: active });
  }
  if (method === 'GET' && browserId && path.endsWith('/captcha')) {
    if ((created.get(browserId)?.captcha as { solve?: string } | undefined)?.solve !== 'auto') return Response.json({ error: 'off', code: 'captcha_off' }, { status: 409 });
    const count = solved.get(browserId) ?? 0;
    return Response.json({
      settings: { solve: 'auto' },
      totals: { solved: count, passed: 0, failed: 0, pending: 0, spend_usd: count * 0.0008 },
      solves: count ? [{ id: 'cap_1', type: 'recaptcha_v2', host: 'www.example.com', status: 'solved', code: null, created_at: '2026-12-05T12:00:00Z' }] : [],
    });
  }
  if (method === 'GET' && browserId) {
    const s = status.get(browserId);
    if (!s) return Response.json({ error: 'not found', code: 'not_found' }, { status: 404 });
    const c = created.get(browserId) ?? {};
    const captcha = c.captcha as { solve?: string; max_solves?: number } | undefined;
    return Response.json({
      id: browserId,
      status: s,
      headful: false,
      proxy: c.proxy ?? null,
      sandbox_id: `sbx_${browserId.slice(4)}`,
      usage: { running_seconds: 60, residential_bytes: 1024 },
      handoff: handoffs.get(browserId) ?? null,
      captcha: captcha ? { solve: captcha.solve, max_solves: captcha.max_solves } : { solve: 'off' },
    });
  }
  if (method === 'DELETE' && browserId) {
    status.set(browserId, 'deleted');
    return Response.json({ id: browserId, status: 'deleted' });
  }
  return Response.json({ error: `unexpected ${method} ${path}` }, { status: 500 });
});

let project: import('../../../__tests__/helpers/integration-fixtures').SeededProject;
let connectorId: string;

async function newSession(): Promise<string> {
  const sessionId = await fixtures.seedSession(project, USER);
  await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId, accountId: project.account_id, projectId: project.project_id, provider: 'platinum', status: 'active' });
  return sessionId;
}

function launch(sessionId: string) {
  return launchSessionBrowser({ projectId: project.project_id, accountId: project.account_id, sessionId, userId: USER, projectMetadata: ON, mayUseAccount: async () => true });
}

/** The agent's own call through the real gateway, naming no account. */
function agent(sessionId: string, actionPath: string, args: Record<string, unknown> = {}) {
  return handleCall(
    makeDbGatewayDeps({ userId: USER, accountId: project.account_id, projectId: project.project_id, sessionId, subject: { userId: USER, groupIds: [] }, agentGrant: null } as never),
    { projectId: project.project_id, accountId: project.account_id, subject: { userId: USER, groupIds: [] }, sessionId, connectorSlug: 'kortix-browser', actionPath, args },
  ) as Promise<{ status: string; risk?: string; output?: Record<string, unknown>; reason?: string; message?: string }>;
}

const person = (sessionId: string) => ({ projectId: project.project_id, sessionId, mayUseAccount: async () => true });

async function openRun(sessionId: string) {
  const [run] = await db
    .select()
    .from(browserAccountRuns)
    .where(and(eq(browserAccountRuns.sessionId, sessionId), eq(browserAccountRuns.purpose, 'session'), isNull(browserAccountRuns.closedAt)));
  return run ?? null;
}

async function steersFor(sessionId: string) {
  return db
    .select({ source: sessionLifecycleCommands.source, key: sessionLifecycleCommands.idempotencyKey, payload: sessionLifecycleCommands.payload })
    .from(sessionLifecycleCommands)
    .where(and(eq(sessionLifecycleCommands.sessionId, sessionId), like(sessionLifecycleCommands.idempotencyKey, 'browser-request:%')));
}

async function sessionMeta(sessionId: string): Promise<Record<string, unknown>> {
  const [row] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
  return (row?.metadata ?? {}) as Record<string, unknown>;
}

const creates = () => calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers');

beforeAll(async () => {
  project = await fixtures.seedProject(`browser-request-${crypto.randomUUID().slice(0, 8)}`, { metadata: ON });
  await db.insert(creditAccounts).values({ accountId: project.account_id, tier: 'free', balance: '10', nonExpiringCredits: '10' });
  connectorId = crypto.randomUUID();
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
});

beforeEach(() => {
  captchaAnswer = 'accept';
  handoffLinkAnswer = 'accept';
  handoffModeAnswer = 'accept';
  createAnswer = 'ok';
  resetCreateRefusalsForTests();
});

afterAll(async () => {
  setPlatinumBrowsersFetchForTests(null);
  await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.accountId, project.account_id));
  await db.delete(connectors).where(eq(connectors.connectorId, connectorId));
  await db.delete(sandboxComputeSessions).where(eq(sandboxComputeSessions.accountId, project.account_id));
  await db.delete(browserAccountRuns).where(eq(browserAccountRuns.accountId, project.account_id));
  await db.delete(sessionSandboxes).where(eq(sessionSandboxes.accountId, project.account_id));
  await db.delete(creditLedger).where(eq(creditLedger.accountId, project.account_id));
  await db.delete(creditAccounts).where(eq(creditAccounts.accountId, project.account_id));
  await fixtures.removeSeeded([project]);
});

test('request_human: one handoff holds the agent, the panel shows why, Take over drives within it, Done resumes the agent once on the same browser', async () => {
  const session = await newSession();
  expect(await agent(session, 'open')).toMatchObject({ status: 'ok' });
  const run = (await openRun(session))!;
  const browserId = run.platinumBrowserId!;

  const asked = await agent(session, 'request_human', { reason: 'Sign in to Example' });
  // It reaches no one's identity: the gateway runs it as a read, so no workspace rule asks first.
  expect(asked).toMatchObject({ status: 'ok', risk: 'read', output: { status: 'waiting', reason: 'Sign in to Example', browser: 'session', account: null } });
  const requestId = asked.output!.request_id as string;
  expect(requestId).toMatch(/^hnd_/);
  expect(String(asked.output!.next)).toContain('End your turn');
  const started = calls.filter((c) => c.path === `/v1/browsers/${browserId}/handoff`);
  expect(started).toHaveLength(1);
  expect(started[0]!.body).toEqual({ instructions: 'Sign in to Example', timeout_seconds: 1800, block: 'input', mode: 'drive' });

  // Asking again while it waits answers the same request; Platinum is not asked for a second handoff.
  expect(await agent(session, 'request_human', { reason: 'Sign in to Example' })).toMatchObject({ status: 'ok', output: { request_id: requestId } });
  expect(calls.filter((c) => c.path === `/v1/browsers/${browserId}/handoff`)).toHaveLength(1);

  // The panel: the agent's request, that the browser is held for it, and the line above the live view.
  expect(await sessionBrowserView({ ...person(session), projectMetadata: ON })).toMatchObject({
    request: { id: requestId, reason: 'Sign in to Example' },
    takeover: { active: true },
    activity: { kind: 'waiting', text: 'Waiting for you: Sign in to Example', detail: 'Sign in to Example' },
  });
  // The connector's status names it for the agent too.
  expect(await agent(session, 'status')).toMatchObject({ status: 'ok', output: { waiting_for_person: { reason: 'Sign in to Example' } } });

  // Take over: the link of the agent’s handoff, no second handoff.
  const held = await takeOverSessionBrowser(person(session));
  // The handoff's own link, kept sealed since request_human: the only one that takes input during the handoff.
  expect(held).toMatchObject({ handoff_id: requestId, live_url: `https://live.invalid/#${browserId}-handoff-${requestId}` });
  expect(JSON.stringify(await sessionMeta(session))).not.toContain('live.invalid');
  expect(calls.filter((c) => c.path === `/v1/browsers/${browserId}/handoff`)).toHaveLength(1);

  // Done: the handoff ends, the request is cleared, the agent is told once.
  expect(await releaseSessionBrowser({ ...person(session), handoffId: requestId, userId: USER })).toEqual({ released: true });
  expect(calls.filter((c) => c.path === `/v1/browsers/${browserId}/handoff/complete`).at(-1)!.body).toEqual({ result: 'done', handoff_id: requestId });
  expect((await sessionMeta(session)).browser_request).toBeUndefined();
  const steers = await steersFor(session);
  expect(steers).toHaveLength(1);
  expect(steers[0]!.source).toBe('system:browser-request');
  expect(steers[0]!.key).toBe(`browser-request:${session}:${requestId}`);
  expect(JSON.stringify(steers[0]!.payload)).toContain('on the same tab');
  // A second Done tells nothing more, and the agent keeps the same browser.
  expect(await releaseSessionBrowser({ ...person(session), handoffId: requestId, userId: USER })).toEqual({ released: false });
  expect(await steersFor(session)).toHaveLength(1);
  expect((await openRun(session))!.platinumBrowserId).toBe(browserId);
  expect(await sessionBrowserView({ ...person(session), projectMetadata: ON })).toMatchObject({ request: null, activity: null });
});

test('Take over for one request: control only while that request waits, never a new handoff or the agent’s next request', async () => {
  const session = await newSession();
  await launch(session);
  const browserId = (await openRun(session))!.platinumBrowserId!;
  const started = () => calls.filter((c) => c.path === `/v1/browsers/${browserId}/handoff`).length;
  const first = (await agent(session, 'request_human', { reason: 'Sign in to Example' })).output!.request_id as string;
  expect(await takeOverSessionBrowser({ ...person(session), handoffId: first })).toMatchObject({ handoff_id: first });

  // It ran out: nothing waits, and no handoff starts in its place.
  handoffs.get(browserId)!.status = 'timeout';
  expect(await takeOverSessionBrowser({ ...person(session), handoffId: first }).catch((e) => e)).toMatchObject({ status: 409, code: 'session_browser_request_ended' });
  expect(started()).toBe(1);

  // The agent asked again: the earlier card does not take the new request, which keeps waiting.
  const second = (await agent(session, 'request_human', { reason: 'Sign in to Example' })).output!.request_id as string;
  expect(second).not.toBe(first);
  expect(await takeOverSessionBrowser({ ...person(session), handoffId: first }).catch((e) => e)).toMatchObject({ status: 409, code: 'session_browser_request_ended' });
  expect(handoffs.get(browserId)).toMatchObject({ id: second, status: 'active' });
  expect(await takeOverSessionBrowser({ ...person(session), handoffId: second })).toMatchObject({ handoff_id: second });
  expect(await releaseSessionBrowser({ ...person(session), handoffId: second, userId: USER })).toEqual({ released: true });
});

test('a request nobody finished in time is told to the agent at the next sweep', async () => {
  const session = await newSession();
  await launch(session);
  const browserId = (await openRun(session))!.platinumBrowserId!;
  const asked = await agent(session, 'request_human', { reason: 'Solve the captcha on example.com' });
  const requestId = asked.output!.request_id as string;
  // Still waiting: the sweep leaves it alone.
  expect((await sweepSessionBrowsers()).requestsEnded).toBe(0);
  handoffs.get(browserId)!.status = 'timeout';
  const swept = await sweepSessionBrowsers();
  expect(swept.requestsEnded).toBe(1);
  const steers = await steersFor(session);
  expect(steers).toHaveLength(1);
  expect(steers[0]!.key).toBe(`browser-request:${session}:${requestId}`);
  expect(JSON.stringify(steers[0]!.payload)).toContain('in time');
  expect((await sweepSessionBrowsers()).requestsEnded).toBe(0);
});

test('a person stops the session while the agent waits: the request ends silently, no message, no box restart', async () => {
  const session = await newSession();
  await launch(session);
  const run = (await openRun(session))!;
  const asked = await agent(session, 'request_human', { reason: 'Solve the captcha on example.com' });
  expect(asked.output!.request_id).toMatch(/^hnd_/);
  // The person stops the session: its box is no longer running.
  await db.update(sessionSandboxes).set({ status: 'stopped' }).where(eq(sessionSandboxes.sessionId, session));
  // A young run is left alone by the browser sweep, but the request ends at once, untold.
  expect((await sweepSessionBrowsers()).requestsEnded).toBe(1);
  expect((await sessionMeta(session)).browser_request).toBeUndefined();
  // Dev's sequence: the browser is gone while its run still reads open, then the run ages past the create window.
  status.set(run.platinumBrowserId!, 'deleted');
  await sweepSessionBrowsers();
  await db.update(browserAccountRuns).set({ openedAt: new Date(Date.now() - 10 * 60_000) }).where(eq(browserAccountRuns.runId, run.runId));
  await sweepSessionBrowsers();
  expect(await openRun(session)).toBeNull();
  // Nothing was queued for the session: no notice, so nothing restarts its box.
  const queued = await db.select({ source: sessionLifecycleCommands.source }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, session));
  expect(queued).toHaveLength(0);
  const [box] = await db.select({ status: sessionSandboxes.status }).from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, session));
  expect(box!.status).toBe('stopped');
});

test('request_human refusals: no browser, no reason, a person already in control', async () => {
  const session = await newSession();
  // A refusal is the tool's error text, which the agent reads.
  expect(await agent(session, 'request_human', { reason: 'Sign in' })).toMatchObject({ upstreamError: expect.stringContaining('session_browser_none') });
  await launch(session);
  expect(JSON.stringify(await agent(session, 'request_human', { reason: '   ' }))).toContain('request_reason_required');
  // A person took control from the panel (not the agent's request): the agent waits for them instead.
  await takeOverSessionBrowser(person(session));
  expect(JSON.stringify(await agent(session, 'request_human', { reason: 'Sign in' }))).toContain('session_browser_takeover_active');
  expect(await steersFor(session)).toHaveLength(0);
});

test('captcha: every browser asks Platinum for auto with its per-browser cap; status reads the latest challenge from Platinum', async () => {
  const session = await newSession();
  await launch(session);
  expect(creates().at(-1)!.body.captcha).toEqual({ solve: 'auto', max_solves: 25 });
  const browserId = (await openRun(session))!.platinumBrowserId!;
  solved.set(browserId, 3);
  expect(await sessionBrowserView({ ...person(session), projectMetadata: ON })).toMatchObject({
    captcha: { mode: 'auto', solved: 3, last: { type: 'recaptcha_v2', status: 'solved' } },
  });
  expect(await agent(session, 'status')).toMatchObject({ output: { captcha: 'auto', captcha_last: { type: 'recaptcha_v2', status: 'solved' } } });
});

test('captcha refused by an older Platinum: the same create without it, remembered; the browser reports off, no error', async () => {
  captchaAnswer = 'unknown_key';
  const session = await newSession();
  const before = creates().length;
  expect(await launch(session)).toMatchObject({ kind: 'cloud' });
  expect(creates().slice(before).map((c) => c.body.captcha)).toEqual([{ solve: 'auto', max_solves: 25 }, undefined]);
  // Remembered: the next create does not ask first.
  await launch(await newSession());
  expect(creates().slice(before + 2).map((c) => c.body.captcha)).toEqual([undefined]);
  expect(await agent(session, 'status')).toMatchObject({ output: { captcha: 'off' } });
  expect(await sessionBrowserView({ ...person(session), projectMetadata: ON })).toMatchObject({ captcha: { mode: 'off', last: null } });
});

test('Take over asks for a drive handoff (an address bar, tabs to open and close); a link to watch stays a view link', async () => {
  const session = await newSession();
  await launch(session);
  const browserId = (await openRun(session))!.platinumBrowserId!;
  const sent = (path: string) => calls.filter((c) => c.path === `/v1/browsers/${browserId}/${path}`).map((c) => c.body);

  expect(await takeOverSessionBrowser(person(session))).toMatchObject({ handoff_id: handoffs.get(browserId)!.id });
  expect(sent('handoff')).toEqual([{ instructions: "The agent's clicks and typing are held until you press Done.", timeout_seconds: 1800, block: 'input', mode: 'drive' }]);
  // Any other refusal is the answer: a browser someone already holds is not asked for again without the mode.
  expect(await takeOverSessionBrowser(person(session)).catch((e) => e)).toMatchObject({ status: 409 });
  expect(sent('handoff')).toHaveLength(2);

  await sessionBrowserLiveLink({ ...person(session), mode: 'view' });
  expect(sent('live-url')).toEqual([{ mode: 'view', ttl_seconds: 900 }]);
});

test('a Platinum older than the handoff mode: Take over and request_human start the same handoff without it', async () => {
  handoffModeAnswer = 'unknown_key';
  const taken = await newSession();
  await launch(taken);
  const takenBrowser = (await openRun(taken))!.platinumBrowserId!;
  const held = await takeOverSessionBrowser(person(taken));
  expect(held).toMatchObject({ handoff_id: handoffs.get(takenBrowser)!.id, live_url: `https://live.invalid/#${takenBrowser}-handoff-${held.handoff_id}` });
  const instructions = "The agent's clicks and typing are held until you press Done.";
  expect(calls.filter((c) => c.path === `/v1/browsers/${takenBrowser}/handoff`).map((c) => c.body)).toEqual([
    { instructions, timeout_seconds: 1800, block: 'input', mode: 'drive' },
    { instructions, timeout_seconds: 1800, block: 'input' },
  ]);

  const asking = await newSession();
  await launch(asking);
  expect(await agent(asking, 'request_human', { reason: 'Sign in to Example' })).toMatchObject({ status: 'ok', output: { status: 'waiting' } });
});

test('the person drives within the agent\'s request on the handoff\'s own link; an older request gets a drive link naming it', async () => {
  const session = await newSession();
  await launch(session);
  const browserId = (await openRun(session))!.platinumBrowserId!;
  const requestId = (await agent(session, 'request_human', { reason: 'Sign in to Example' })).output!.request_id as string;
  const mints = () => calls.filter((c) => c.path === `/v1/browsers/${browserId}/live-url`).length;
  const before = mints();
  expect(await takeOverSessionBrowser(person(session))).toMatchObject({ handoff_id: requestId, live_url: `https://live.invalid/#${browserId}-handoff-${requestId}` });
  expect(mints()).toBe(before);
  // A request saved before its link was kept: a drive link that names the handoff.
  const meta = await sessionMeta(session);
  const { link: _sealed, ...older } = meta.browser_request as Record<string, unknown>;
  await db.update(projectSessions).set({ metadata: { ...meta, browser_request: older } }).where(eq(projectSessions.sessionId, session));
  expect(await takeOverSessionBrowser(person(session))).toMatchObject({ handoff_id: requestId, live_url: `https://live.invalid/#${browserId}-drive-${requestId}` });
  expect(calls.filter((c) => c.path === `/v1/browsers/${browserId}/live-url`).at(-1)!.body).toEqual({ mode: 'drive', ttl_seconds: expect.any(Number), handoff_id: requestId });
  // A Platinum without hand-off links refuses the field: the same drive link without it.
  handoffLinkAnswer = 'unknown_key';
  expect(await takeOverSessionBrowser(person(session))).toMatchObject({ handoff_id: requestId, live_url: `https://live.invalid/#${browserId}-drive` });
});

test('a request whose browser idle-paused while it waited: the take-over resumes it and hands the person a fresh link for the request', async () => {
  handoffLinkAnswer = 'accept';
  const session = await newSession();
  await launch(session);
  const browserId = (await openRun(session))!.platinumBrowserId!;
  const requestId = (await agent(session, 'request_human', { reason: 'Enter the code sent to your phone' })).output!.request_id as string;
  // Platinum after a filter generation change (#4281): a paused restricted browser wakes only on its own
  // resume, which revokes every earlier URL, the request's saved link included.
  status.set(browserId, 'paused');
  const held = await takeOverSessionBrowser(person(session));
  expect(calls.filter((c) => c.method === 'POST' && c.path === `/v1/browsers/${browserId}/resume`)).toHaveLength(1);
  expect(held).toMatchObject({ handoff_id: requestId, live_url: `https://live.invalid/#${browserId}-drive-${requestId}` });
  expect(status.get(browserId)).toBe('running');
});

test('Done on the handoff\'s own page: the panel\'s release still tells the waiting agent at once, once', async () => {
  const session = await newSession();
  await launch(session);
  const browserId = (await openRun(session))!.platinumBrowserId!;
  const requestId = (await agent(session, 'request_human', { reason: 'Sign in to Example' })).output!.request_id as string;
  // The person pressed Done in the frame: Platinum ended the handoff before the panel asked.
  handoffs.get(browserId)!.status = 'done';
  expect(await releaseSessionBrowser({ ...person(session), handoffId: requestId, userId: USER })).toEqual({ released: true });
  expect((await sessionMeta(session)).browser_request).toBeUndefined();
  expect(await steersFor(session)).toHaveLength(1);
  // A second release, or the sweep, tells nothing more.
  expect(await releaseSessionBrowser({ ...person(session), handoffId: requestId, userId: USER })).toEqual({ released: false });
  expect((await sweepSessionBrowsers()).requestsEnded).toBe(0);
  expect(await steersFor(session)).toHaveLength(1);
});

test('Platinum asks for a retry (browser image setup after a release): starting, not the sandbox browser, for a bounded time', async () => {
  const session = await newSession();
  createAnswer = 'template_setup';
  // The agent is told to run the command again; it does not browse where its person cannot watch.
  await expect(launch(session)).rejects.toMatchObject({ status: 409, code: 'session_browser_starting' });
  await expect(launch(session)).rejects.toMatchObject({ code: 'session_browser_starting' });
  expect(await openRun(session)).toBeNull();
  // Platinum is back: the next launch gets the Agent browser.
  createAnswer = 'ok';
  expect(await launch(session)).toMatchObject({ kind: 'cloud' });
  // A refusal that lasts past the bound (the first one 5 minutes ago): the sandbox's browser, as before.
  const other = await newSession();
  createAnswer = 'template_setup';
  await expect(launch(other)).rejects.toMatchObject({ code: 'session_browser_starting' });
  await db.update(browserAccountRuns).set({ openedAt: new Date(Date.now() - 5 * 60_000) }).where(eq(browserAccountRuns.sessionId, other));
  expect(await launch(other)).toMatchObject({ kind: 'local', reason: 'platinum_browser_template_unavailable' });
});
