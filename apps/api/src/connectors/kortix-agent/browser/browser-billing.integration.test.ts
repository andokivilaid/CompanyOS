/**
 * Real-Postgres money contract for the Browser connector on a Kortix-managed
 * deployment (billing on): a Browser account's browser is paid for exactly like
 * a sandbox. Its compute window settles through the same meter at the same list
 * rate as a session sandbox of the same size (2 vCPU / 2 GB / 10 GB), into the
 * same wallet as a `compute_debit`; its managed-proxy bytes are debited through
 * the residential-proxy feed's charge path as a `proxy_debit`, and its CAPTCHA
 * solves through the same path as a `captcha_debit`, once per solve; its window runs
 * on Platinum's own start, pause and resume times; a paused browser's disk is
 * the workspace's; a browser Kortix never recorded is charged when found; and a workspace
 * whose wallet cannot pay is refused a new browser with the same `402` a session
 * start answers, before Platinum is asked for anything. Only Platinum is fake.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';

// Billing is a managed-deployment feature; config validates at import time.
Object.assign(process.env, {
  KORTIX_BILLING_INTERNAL_ENABLED: 'true',
  STRIPE_SECRET_KEY: 'sk_test_browser_billing',
  STRIPE_WEBHOOK_SECRET: 'whsec_browser_billing',
  KORTIX_URL: 'http://127.0.0.1:1',
  PLATINUM_API_KEY: 'pt_test_browser_billing',
  PLATINUM_API_URL: 'https://platinum.invalid',
});
process.env.API_KEY_SECRET ||= 'browser-billing-test-secret-0123456789abcdef';

const { browserAccountRuns, browserAccounts, connectorConnections, connectors, creditAccounts, creditLedger, sandboxComputeSessions } = await import('@kortix/db');
const { and, asc, eq, sql } = await import('drizzle-orm');
const { db } = await import('../../../shared/db');
const fixtures = await import('../../../__tests__/helpers/integration-fixtures');
const { invalidateAccountBilling } = await import('../../../billing/services/billing-cache');
const { checkBillingAdmission } = await import('../../../billing/services/billing-gate');
const { calculateComputeCost, endComputeSession, startComputeSession } = await import('../../../billing/services/compute-metering');
const { CAPTCHA_SOLVE_EVENT_TYPE, RESIDENTIAL_PROXY_EVENT_TYPE, residentialProxyChargeDeps, syncResidentialProxyCharges } = await import('../../../billing/services/residential-proxy-charges');
const { kortixAgentMcpUrl } = await import('../host');
const { setPlatinumBrowsersFetchForTests } = await import('./platinum');
const { closeForCaller, deleteBrowserAccount, openForCaller, recordBrowserRun, startConnect } = await import('./accounts');
const { meterBrowserClosed, meterBrowserOpened } = await import('./usage');
const { sweepBrowserAccounts } = await import('./sweep');
const { resolveBoxOwners } = await import('../../../billing/services/box-disk-charges');
const { BROWSER_SPEC } = await import('./usage');

const USER = crypto.randomUUID();
const creates: Array<Record<string, unknown>> = [];
let n = 0;
/** Platinum's state per browser and per sandbox, as the fake answers it. */
const browserStatus = new Map<string, string>();
const sandboxTimes = new Map<string, { state: string; startedAt: string; stoppedAt: string | null }>();
/** Browsers Platinum lists for an account (GET /v1/browsers?metadata[kortix_browser_account]=…). */
const listed = new Map<string, Array<Record<string, unknown>>>();
const secondsAgo = (s: number) => new Date(Date.now() - s * 1000).toISOString();
/** CDP URLs Kortix asked Platinum for, by browser. */
const mints: string[] = [];

setPlatinumBrowsersFetchForTests(async (url, init) => {
  const method = init?.method ?? 'GET';
  const parsed = new URL(url);
  const path = parsed.pathname;
  const browserId = /^\/v1\/browsers\/(brw_[^/]+)/.exec(path)?.[1];
  const sandboxId = /^\/v1\/sandboxes\/(sbx_[^/]+)$/.exec(path)?.[1];
  if (method === 'POST' && path === '/v1/browsers') {
    n += 1;
    creates.push(JSON.parse(String(init?.body ?? '{}')));
    // The sandbox started 40 s ago; the browser was handed out 10 s later (a profile load, Chromium's start), its ready
    // mark (created_at + started_in_ms), which is where Platinum starts billing it.
    sandboxTimes.set(`sbx_bill${n}`, { state: 'running', startedAt: secondsAgo(40), stoppedAt: null });
    return Response.json({ id: `brw_bill${n}`, status: 'running', sandbox_id: `sbx_bill${n}`, cdp_url: `wss://cdp.invalid/brw_bill${n}`,
      created_at: secondsAgo(40), started_in_ms: 10_000 }, { status: 201 });
  }
  if (method === 'POST' && browserId && path.endsWith('/save-profile')) return Response.json({ cookie_count: 3, origins: ['https://www.example.com'] });
  if (method === 'POST' && browserId && path.endsWith('/cdp-url')) {
    mints.push(browserId);
    return Response.json({ cdp_url: `wss://cdp.invalid/${browserId}/fresh`, expires_at: new Date(Date.now() + 1_800_000).toISOString() });
  }
  if (method === 'POST' && browserId && path.endsWith('/resume')) {
    // Resumed now: its sandbox starts again.
    browserStatus.set(browserId, 'running');
    const sandbox = `sbx_${browserId.slice(4)}`;
    sandboxTimes.set(sandbox, { state: 'running', startedAt: secondsAgo(0), stoppedAt: null });
    return Response.json({ id: browserId, status: 'running' });
  }
  if (method === 'GET' && browserId) return Response.json({ id: browserId, status: browserStatus.get(browserId) ?? 'running', usage: { running_seconds: 600, residential_bytes: 52_428_800 } });
  if (method === 'DELETE' && browserId) return Response.json({ id: browserId, status: 'deleted' });
  if (method === 'DELETE' && path.startsWith('/v1/browsers/profiles/')) return Response.json({ deleted: true });
  if (method === 'GET' && sandboxId) return sandboxTimes.has(sandboxId) ? Response.json({ id: sandboxId, ...sandboxTimes.get(sandboxId) }) : Response.json({ error: 'not found' }, { status: 404 });
  if (method === 'GET' && path === '/v1/browsers') return Response.json({ rows: listed.get(parsed.searchParams.get('metadata[kortix_browser_account]') ?? '') ?? [] });
  return Response.json({ error: `unexpected ${method} ${path}` }, { status: 500 });
});

let project: import('../../../__tests__/helpers/integration-fixtures').SeededProject;
let sessionId: string;
let connectionId: string;
const BALANCE = 10;

async function balance(): Promise<number> {
  const [row] = await db.select({ balance: creditAccounts.balance }).from(creditAccounts).where(eq(creditAccounts.accountId, project.account_id));
  return Number(row!.balance);
}

async function debits(kind: 'compute_debit' | 'proxy_debit' | 'captcha_debit') {
  return db
    .select({ amount: creditLedger.amount, description: creditLedger.description })
    .from(creditLedger)
    .where(and(eq(creditLedger.accountId, project.account_id), sql`${creditLedger.metadata}->>'ledger_type' = ${kind}`))
    .orderBy(asc(creditLedger.createdAt));
}

/** Move a window's start back by `minutes`: the browser ran that long. */
async function ranFor(windowSandboxId: string, minutes: number) {
  const back = new Date(Date.now() - minutes * 60_000).toISOString();
  await db
    .update(sandboxComputeSessions)
    .set({ startedAt: back, lastBilledAt: back })
    .where(and(eq(sandboxComputeSessions.sandboxId, windowSandboxId), sql`${sandboxComputeSessions.endedAt} IS NULL`));
}

beforeAll(async () => {
  project = await fixtures.seedProject(`browser-billing-${crypto.randomUUID().slice(0, 8)}`, { metadata: { experimental: { platinum_browser: true } } });
  await db.insert(creditAccounts).values({ accountId: project.account_id, tier: 'free', balance: String(BALANCE), nonExpiringCredits: String(BALANCE) });
  sessionId = await fixtures.seedSession(project, USER);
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
  connectionId = crypto.randomUUID();
  await db.insert(connectorConnections).values({
    connectionId,
    accountId: project.account_id,
    projectId: project.project_id,
    connectorId,
    label: 'Billing (demo@example.test)',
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
    country: 'US',
    state: 'connected',
    platinumProfileId: 'bpf_billing',
  });
});

afterAll(async () => {
  setPlatinumBrowsersFetchForTests(null);
  await db.delete(sandboxComputeSessions).where(eq(sandboxComputeSessions.accountId, project.account_id));
  await db.delete(browserAccountRuns).where(eq(browserAccountRuns.accountId, project.account_id));
  await db.delete(browserAccounts).where(eq(browserAccounts.accountId, project.account_id));
  await db.delete(creditLedger).where(eq(creditLedger.accountId, project.account_id));
  await db.delete(creditAccounts).where(eq(creditAccounts.accountId, project.account_id));
  await fixtures.removeSeeded([project]);
});

test('a browser open for 10 minutes costs the workspace what a 2 vCPU / 2 GB / 10 GB sandbox costs for 10 minutes', async () => {
  const caller = { sessionId, userId: USER };
  await openForCaller({ projectId: project.project_id, connectionId, caller });
  const [run] = await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.browserAccountId, sql`(select browser_account_id from kortix.browser_accounts where connection_id = ${connectionId})`));
  expect(run).toMatchObject({ purpose: 'agent', sessionId, platinumSandboxId: 'sbx_bill1' });
  await ranFor(run!.runId, 10);

  // A session sandbox of the same size, open for the same 10 minutes, on the same meter.
  const sandboxId = crypto.randomUUID();
  await startComputeSession({ sandboxId, accountId: project.account_id, sessionId, actorUserId: USER, provider: 'platinum', spec: BROWSER_SPEC, workloadType: 'session' });
  await ranFor(sandboxId, 10);

  const before = await balance();
  await closeForCaller({ projectId: project.project_id, connectionId, caller });
  await endComputeSession(sandboxId);

  const [browserWindow] = await db.select().from(sandboxComputeSessions).where(eq(sandboxComputeSessions.sandboxId, run!.runId));
  const [sandboxWindow] = await db.select().from(sandboxComputeSessions).where(eq(sandboxComputeSessions.sandboxId, sandboxId));
  expect(browserWindow).toMatchObject({ workloadType: 'browser', state: 'finalized', cpuCores: 2, memoryGb: 2, diskGb: 10 });
  const expected = calculateComputeCost(BROWSER_SPEC, 600);
  expect(expected).toBeGreaterThan(0);
  // Same rate for the same size: the browser's charge equals the sandbox's, within a second of wall clock.
  expect(Number(browserWindow!.costUsd)).toBeCloseTo(Number(sandboxWindow!.costUsd), 4);
  expect(Number(browserWindow!.costUsd)).toBeCloseTo(expected, 3);

  const computeDebits = await debits('compute_debit');
  expect(computeDebits).toHaveLength(2);
  const charged = computeDebits.reduce((sum, d) => sum + Math.abs(Number(d.amount)), 0);
  expect(before - (await balance())).toBeCloseTo(charged, 6);
  expect(charged).toBeCloseTo(Number(browserWindow!.costUsd) + Number(sandboxWindow!.costUsd), 5); // each window rounds to micro-dollars on its own
});

test('the browser\'s managed-proxy bytes are debited through the residential feed, labelled with the session', async () => {
  const before = await balance();
  // A browser of a workspace with no credit account (its compute is not metered either): skipped, and the feed goes on.
  const uncharged = crypto.randomUUID();
  await db.insert(browserAccountRuns).values({ browserAccountId: crypto.randomUUID(), accountId: uncharged, projectId: crypto.randomUUID(), purpose: 'agent', platinumBrowserId: 'brw_nocredit', platinumSandboxId: 'sbx_nocredit' });
  const deps = {
    ...residentialProxyChargeDeps,
    feeds: () => [{ eventType: RESIDENTIAL_PROXY_EVENT_TYPE, cursorKey: `test.browser-billing.${project.account_id}` }],
    page: async () => ({
      events: [
        { id: `evt_${crypto.randomUUID()}`, sandbox_id: 'sbx_nocredit', quantity: 1_000_000, amount_micros: 7_451, cursor: 'c0' },
        { id: `evt_${crypto.randomUUID()}`, sandbox_id: 'sbx_bill1', quantity: 52_428_800, amount_micros: 425_000, cursor: 'c1' },
      ],
      next_cursor: null,
    }),
    readCursor: async () => null,
    writeCursor: async () => {},
  };
  expect(await syncResidentialProxyCharges(deps)).toEqual({ debited: 1, skipped: 1 });
  await db.delete(browserAccountRuns).where(eq(browserAccountRuns.accountId, uncharged));
  const proxy = await debits('proxy_debit');
  expect(proxy).toHaveLength(1);
  expect(Math.abs(Number(proxy[0]!.amount))).toBeCloseTo(0.425, 6);
  expect(proxy[0]!.description).toBe(`Residential proxy · ${sessionId} · 52.4 MB`);
  expect(before - (await balance())).toBeCloseTo(0.425, 6);
});

test('a CAPTCHA solve is charged once, at Platinum\'s price, to the browser\'s workspace; a replay charges nothing', async () => {
  const before = await balance();
  // A browser of a workspace with no credit account: skipped, and the feed goes on.
  const uncharged = crypto.randomUUID();
  await db.insert(browserAccountRuns).values({ browserAccountId: crypto.randomUUID(), accountId: uncharged, projectId: crypto.randomUUID(), purpose: 'agent', platinumBrowserId: 'brw_nocredit_captcha', platinumSandboxId: 'sbx_nocredit_captcha' });
  const solved = `bill_captcha:brw_bill1:${crypto.randomUUID()}`;
  const deps = {
    ...residentialProxyChargeDeps,
    feeds: () => [{ eventType: CAPTCHA_SOLVE_EVENT_TYPE, cursorKey: `test.browser-billing.captcha.${project.account_id}` }],
    page: async () => ({
      events: [
        { id: `bill_captcha:brw_nocredit_captcha:${crypto.randomUUID()}`, sandbox_id: 'sbx_nocredit_captcha', size_class: 'turnstile', quantity: 1, amount_micros: 5_000, cursor: 'c0' },
        { id: solved, sandbox_id: 'sbx_bill1', size_class: 'turnstile', quantity: 1, amount_micros: 5_000, cursor: 'c1' },
      ],
      next_cursor: null,
    }),
    // No stored cursor: every tick reads the same page, as after a cursor write that did not land.
    readCursor: async () => null,
    writeCursor: async () => {},
  };
  expect(await syncResidentialProxyCharges(deps)).toEqual({ debited: 1, skipped: 1 });
  expect(await syncResidentialProxyCharges(deps)).toEqual({ debited: 1, skipped: 1 });
  await db.delete(browserAccountRuns).where(eq(browserAccountRuns.accountId, uncharged));

  const captcha = await debits('captcha_debit');
  expect(captcha).toHaveLength(1);
  expect(Math.abs(Number(captcha[0]!.amount))).toBeCloseTo(0.005, 8);
  expect(captcha[0]!.description).toBe(`Captcha solve · ${sessionId} · turnstile`);
  expect(before - (await balance())).toBeCloseTo(0.005, 8);
});

async function windowsOf(runId: string) {
  return db.select().from(sandboxComputeSessions).where(eq(sandboxComputeSessions.sandboxId, runId)).orderBy(asc(sandboxComputeSessions.createdAt));
}
const near = (a: string | Date, b: string, ms = 2_000) => Math.abs(new Date(a).getTime() - new Date(b).getTime()) < ms;

test('the window opens at the browser\'s hand-out, stops at its idle pause and opens again at its resume', async () => {
  const caller = { sessionId, userId: USER };
  await openForCaller({ projectId: project.project_id, connectionId, caller });
  const [run] = await db.select().from(browserAccountRuns).where(and(eq(browserAccountRuns.accountId, project.account_id), sql`${browserAccountRuns.closedAt} IS NULL`));
  const sandbox = run!.platinumSandboxId!;
  // Platinum bills from the browser's hand-out (30 s ago), not its sandbox's start 40 s ago: so does the window.
  let windows = await windowsOf(run!.runId);
  expect(windows).toHaveLength(1);
  expect(near(windows[0]!.startedAt, secondsAgo(30))).toBe(true);
  expect(near(windows[0]!.startedAt, sandboxTimes.get(sandbox)!.startedAt, 5_000)).toBe(false);

  // The idle timeout paused it 20 s ago: the sweep stops the window there, not at its own minute.
  browserStatus.set(run!.platinumBrowserId!, 'paused');
  sandboxTimes.set(sandbox, { state: 'stopped', startedAt: sandboxTimes.get(sandbox)!.startedAt, stoppedAt: secondsAgo(20) });
  await sweepBrowserAccounts();
  windows = await windowsOf(run!.runId);
  expect(windows).toHaveLength(1);
  expect(windows[0]).toMatchObject({ state: 'stopped' });
  expect(near(windows[0]!.endedAt!, sandboxTimes.get(sandbox)!.stoppedAt!)).toBe(true);
  await sweepBrowserAccounts();
  expect(await windowsOf(run!.runId)).toHaveLength(1);

  // An agent connected: Platinum resumed it 5 s ago. The next window opens at the resume.
  browserStatus.set(run!.platinumBrowserId!, 'running');
  sandboxTimes.set(sandbox, { state: 'running', startedAt: secondsAgo(5), stoppedAt: null });
  await sweepBrowserAccounts();
  windows = await windowsOf(run!.runId);
  expect(windows).toHaveLength(2);
  expect(windows[1]).toMatchObject({ state: 'active', workloadType: 'browser' });
  expect(near(windows[1]!.startedAt, sandboxTimes.get(sandbox)!.startedAt)).toBe(true);

  // A whole wake between two sweeps (resumed, then idle again) is billed from Platinum's times.
  browserStatus.set(run!.platinumBrowserId!, 'paused');
  sandboxTimes.set(sandbox, { state: 'stopped', startedAt: sandboxTimes.get(sandbox)!.startedAt, stoppedAt: secondsAgo(1) });
  await sweepBrowserAccounts();
  const wakeStart = secondsAgo(-1);
  await new Promise((r) => setTimeout(r, 1_200));
  sandboxTimes.set(sandbox, { state: 'stopped', startedAt: wakeStart, stoppedAt: secondsAgo(0) });
  await sweepBrowserAccounts();
  windows = await windowsOf(run!.runId);
  expect(windows).toHaveLength(3);
  expect(windows[2]).toMatchObject({ state: 'stopped' });
  expect(near(windows[2]!.startedAt, wakeStart)).toBe(true);

  // A paused browser's disk belongs to the workspace, like a stopped sandbox's.
  const owners = await resolveBoxOwners([sandbox]);
  expect(owners.get(sandbox)).toMatchObject({ accountId: project.account_id, projectId: project.project_id, sessionId, kortixSandboxId: run!.runId });

  // The lease ends on the paused browser: the sweep resumes it to save the profile, and those seconds are charged.
  await db.update(browserAccounts).set({ leaseExpiresAt: new Date(Date.now() - 1_000) }).where(eq(browserAccounts.connectionId, connectionId));
  await sweepBrowserAccounts();
  windows = await windowsOf(run!.runId);
  expect(windows).toHaveLength(4);
  expect(windows[3]).toMatchObject({ state: 'finalized' });
  expect(near(windows[3]!.startedAt, sandboxTimes.get(sandbox)!.startedAt)).toBe(true);
  const [closedRun] = await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.runId, run!.runId));
  expect(closedRun).toMatchObject({ closeReason: 'lease_ended' });
  expect(closedRun!.closedAt).not.toBeNull();
});

test('one browser, one run, one charge: a create that answers with a browser a cleanup already recorded adds nothing', async () => {
  const [account] = await db.select().from(browserAccounts).where(eq(browserAccounts.connectionId, connectionId));
  const next = `brw_bill${n + 1}`;
  const values = {
    browserAccountId: account!.browserAccountId,
    accountId: project.account_id,
    projectId: project.project_id,
    sessionId,
    userId: null,
    purpose: 'agent' as const,
    platinumBrowserId: next,
    platinumSandboxId: `sbx_bill${n + 1}`,
  };
  // Two callers record the same browser at once: one run.
  const raced = await Promise.all([recordBrowserRun(values), recordBrowserRun(values), recordBrowserRun(values)]);
  expect(raced.filter((r) => r.created)).toHaveLength(1);
  expect(new Set(raced.map((r) => r.run.runId)).size).toBe(1);
  // The cleanup that recorded it charges it (one window) and deletes it.
  const run = raced[0]!.run;
  await meterBrowserOpened(run, connectionId, null);
  await db.update(browserAccountRuns).set({ closedAt: new Date(), closeReason: 'stray' }).where(eq(browserAccountRuns.runId, run.runId));
  await meterBrowserClosed(run.runId);
  const debitsBefore = (await debits('compute_debit')).length;

  // The create in flight answers with that same browser.
  const caller = { sessionId, userId: USER };
  await openForCaller({ projectId: project.project_id, connectionId, caller });
  const runs = await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.platinumBrowserId, next));
  expect(runs).toHaveLength(1);
  expect(await windowsOf(run.runId)).toHaveLength(1);
  await closeForCaller({ projectId: project.project_id, connectionId, caller });
  expect((await debits('compute_debit')).length).toBe(debitsBefore);
});

test('a browser Kortix never recorded (a lost create answer) is charged from its sandbox\'s start when Kortix deletes it', async () => {
  const strayConnection = crypto.randomUUID();
  const [connectorRow] = await db.select({ connectorId: connectors.connectorId }).from(connectors).where(eq(connectors.projectId, project.project_id));
  await db.insert(connectorConnections).values({
    connectionId: strayConnection,
    accountId: project.account_id,
    projectId: project.project_id,
    connectorId: connectorRow!.connectorId,
    label: 'Stray (demo@example.test)',
    status: 'active',
    ownerType: 'project',
  });
  const [account] = await db
    .insert(browserAccounts)
    .values({
      connectionId: strayConnection,
      accountId: project.account_id,
      projectId: project.project_id,
      connectorId: connectorRow!.connectorId,
      siteOrigin: 'https://www.example.com',
      startUrl: 'https://www.example.com/login',
      country: 'US',
      state: 'connected',
      platinumProfileId: 'bpf_stray',
    })
    .returning();
  sandboxTimes.set('sbx_stray', { state: 'running', startedAt: secondsAgo(300), stoppedAt: null });
  listed.set(account!.browserAccountId, [
    { id: 'brw_stray', status: 'running', sandbox_id: 'sbx_stray', metadata: { kortix_purpose: 'agent', kortix_session: sessionId } },
    { id: 'brw_gone', status: 'deleted', sandbox_id: 'sbx_gone' },
  ]);
  const before = (await debits('compute_debit')).length;

  await deleteBrowserAccount({ projectId: project.project_id, connectionId: strayConnection });

  const runs = await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.browserAccountId, account!.browserAccountId));
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ platinumBrowserId: 'brw_stray', platinumSandboxId: 'sbx_stray', sessionId, purpose: 'agent', closeReason: 'stray' });
  const [window] = await windowsOf(runs[0]!.runId);
  expect(window).toMatchObject({ state: 'finalized', workloadType: 'browser', cpuCores: 2, memoryGb: 2, diskGb: 10 });
  // 300 s at the sandbox rate, within the second the test itself takes.
  expect(Number(window!.costUsd)).toBeCloseTo(calculateComputeCost(BROWSER_SPEC, 300), 3);
  expect((await debits('compute_debit')).length).toBe(before + 1);
});

test('a browser never handed out (a create that failed) is deleted and not charged: Platinum bills it nothing', async () => {
  const conn = crypto.randomUUID();
  const [connectorRow] = await db.select({ connectorId: connectors.connectorId }).from(connectors).where(eq(connectors.projectId, project.project_id));
  await db.insert(connectorConnections).values({
    connectionId: conn, accountId: project.account_id, projectId: project.project_id, connectorId: connectorRow!.connectorId,
    label: 'Failed (demo@example.test)', status: 'active', ownerType: 'project',
  });
  const [account] = await db.insert(browserAccounts).values({
    connectionId: conn, accountId: project.account_id, projectId: project.project_id, connectorId: connectorRow!.connectorId,
    siteOrigin: 'https://www.example.com', startUrl: 'https://www.example.com/login', country: 'US', state: 'connected', platinumProfileId: 'bpf_failed',
  }).returning();
  sandboxTimes.set('sbx_failed', { state: 'running', startedAt: secondsAgo(25), stoppedAt: null });
  listed.set(account!.browserAccountId, [
    { id: 'brw_failed', status: 'failed', sandbox_id: 'sbx_failed', created_at: secondsAgo(25), started_in_ms: null, metadata: { kortix_purpose: 'agent', kortix_session: sessionId } },
  ]);
  const before = (await debits('compute_debit')).length;

  await deleteBrowserAccount({ projectId: project.project_id, connectionId: conn });

  expect(await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.browserAccountId, account!.browserAccountId))).toHaveLength(0);
  expect((await debits('compute_debit')).length).toBe(before);
});

test('an empty wallet: a new browser is refused with the 402 a session start answers, before Platinum is asked', async () => {
  await db.update(creditAccounts).set({ balance: '0', nonExpiringCredits: '0', expiringCredits: '0' }).where(eq(creditAccounts.accountId, project.account_id));
  invalidateAccountBilling(project.account_id);
  const gate = await checkBillingAdmission(project.account_id);
  expect(gate.ok).toBe(false);
  const sessionAnswer = gate as Extract<typeof gate, { ok: false }>;
  const createsBefore = creates.length;

  const agent = await openForCaller({ projectId: project.project_id, connectionId, caller: { sessionId, userId: USER } }).catch((e) => e);
  expect(agent).toMatchObject({
    status: 402,
    code: sessionAnswer.reason,
    message: sessionAnswer.message,
    details: { balance: sessionAnswer.balance, billing_state: sessionAnswer.billingState, account_id: project.account_id },
  });
  const person = await startConnect({ projectId: project.project_id, connectionId, userId: USER }).catch((e) => e);
  expect(person).toMatchObject({ status: 402, code: sessionAnswer.reason, message: sessionAnswer.message });
  expect(creates.length).toBe(createsBefore);
  const [row] = await db.select().from(browserAccounts).where(eq(browserAccounts.connectionId, connectionId));
  expect(row).toMatchObject({ leaseHolder: null, platinumBrowserId: null });

  // The session's own running browser keeps working; one its idle timeout paused would run (and cost) again: refused.
  const held = { leaseKind: 'agent' as const, leaseHolder: `session:${sessionId}`, leaseExpiresAt: new Date(Date.now() + 600_000), platinumBrowserId: 'brw_held' };
  await db.update(browserAccounts).set(held).where(eq(browserAccounts.connectionId, connectionId));
  browserStatus.set('brw_held', 'running');
  const reused = await openForCaller({ projectId: project.project_id, connectionId, caller: { sessionId, userId: USER } });
  expect(reused).toMatchObject({ reused: true });
  browserStatus.set('brw_held', 'paused');
  const mintsBefore = mints.length;
  const paused = await openForCaller({ projectId: project.project_id, connectionId, caller: { sessionId, userId: USER } }).catch((e) => e);
  expect(paused).toMatchObject({ status: 402, code: sessionAnswer.reason, message: sessionAnswer.message });
  expect(mints.length).toBe(mintsBefore);
  expect(creates.length).toBe(createsBefore);
});
