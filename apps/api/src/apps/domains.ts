/**
 * Custom domains of an App: `app.acme.com` serves the App, next to its Kortix
 * host. The owner proves control of the domain, points it at Kortix, and Kortix
 * serves it over HTTPS.
 *
 * One domain's life (`kortix.app_domains.status`):
 *
 *   pending ──TXT `_kortix.<hostname>` found──▶ connecting ──edge serves HTTPS──▶ active
 *      ▲                                            │
 *      └────────────── failed ◀── edge refused / 14 days without DNS
 *
 *   1. Add: the hostname is stored `pending` with a random token. Nothing is on
 *      the edge yet, so an unproven domain costs nothing. A claim holds nothing
 *      either: several Apps may claim one hostname, and the first whose TXT
 *      record appears gets it (the others fail with "another App"). Only a
 *      proven domain (`connecting`, `active`) holds its hostname.
 *   2. Ownership: a TXT record `_kortix.<hostname>` = `kortix-verify=<token>`.
 *      Without it, anyone could connect a domain whose DNS still points at
 *      Kortix after its owner left (a dangling CNAME).
 *   3. Connect: only for an account that can pay. Kortix asks the edge to serve
 *      the hostname (domain-edge.ts). The App answers on it from here on; the
 *      edge waits for the CNAME and the certificate.
 *   4. Active: HTTPS works. The first 30-day period is charged now, then one
 *      every 30 days until the domain is removed. A renewal the account cannot
 *      pay takes the domain off the edge (`failed`); verifying it after a
 *      top-up connects it again.
 *
 * Checks run when a person or agent asks (POST …/verify) and every 2 minutes
 * in the worker (worker/jobs/app-domains.ts).
 */
import { randomBytes } from 'node:crypto';
import { appDomainEdgeReleases, appDomains, apps } from '@kortix/db';
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { APP_DOMAIN_CREDITS_PER_MONTH, APP_DOMAIN_MONTHLY_PRICE_USD } from '../billing/services/tiers';
import { settleAndCheckAutoTopup } from '../billing/services/wallet-debits';
import { config } from '../config';
import { logger } from '../lib/logger';
import { creditGateExemptEnv } from '../router/services/credit-gate-env';
import { db } from '../shared/db';
import { isUniqueViolation as uniqueViolation } from '../shared/postgres-errors';
import { TokenBucketRateLimiter } from '../shared/rate-limit';
import { type DnsLookup, dohDnsLookup, ownershipProven, ownershipRecord, pointsAtTarget } from './domain-dns';
import { type DomainEdge, DomainEdgeError, domainCnameTarget, domainEdge } from './domain-edge';
import { budgetedEdge } from './domain-edge-budget';
import { normalizeCustomHostname } from './domain-hostname';
import { forgetCustomDomain, SERVING_DOMAIN_STATUSES } from './domain-lookup';
import { AppAccountUnfundedError, assertAppAccountFunded } from './limits';

export const MAX_DOMAINS_PER_APP = 5;
/** Each domain that holds its hostname takes one route of the zone's shared pool (domain-edge.ts). */
export const MAX_DOMAINS_PER_ACCOUNT = 20;
/**
 * Checks a person or agent asks for (add, verify) per account per minute. A
 * check can call Cloudflare, and the deployment has one API token for every
 * account. Past this, a domain answers as last checked; the worker still
 * checks it every 2 minutes.
 */
const USER_CHECKS_PER_ACCOUNT = { limit: 12, windowMs: 60_000 };
const DAY_MS = 24 * 60 * 60 * 1000;
export const DOMAIN_CHARGE_PERIOD_MS = 30 * DAY_MS;
/** A domain checked this recently answers its stored state: DNS and the edge are not asked again. */
const RECHECK_AFTER_MS = 10_000;
/** The worker stops checking a domain whose TXT record never appeared. A person can still verify it. */
const PENDING_AUTO_CHECK_MS = 7 * DAY_MS;
/** A connected domain whose DNS never reached Kortix is taken off the edge. */
const CONNECT_DEADLINE_MS = 14 * DAY_MS;

export const APP_DOMAIN_STATUSES = ['pending', 'connecting', 'active', 'failed'] as const;
export type AppDomainStatus = (typeof APP_DOMAIN_STATUSES)[number];
export type AppDomainRow = typeof appDomains.$inferSelect;
type AppRow = typeof apps.$inferSelect;

export class AppDomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 402 | 404 | 409 | 503,
  ) {
    super(message);
    this.name = 'AppDomainError';
  }
}

/* ─── The view clients read ─────────────────────────────────────────────── */

export interface AppDomainDnsRecord {
  type: 'TXT' | 'CNAME';
  name: string;
  value: string;
  purpose: 'ownership' | 'routing';
  /** True once Kortix saw the record; the routing record counts when the domain is active. */
  done: boolean;
}

export interface AppDomainView {
  domain_id: string;
  hostname: string;
  status: AppDomainStatus;
  url: string;
  /** What is missing or wrong, in a sentence a person can act on; null when nothing is. */
  message: string | null;
  dns_records: AppDomainDnsRecord[];
  credits_per_month: number;
  next_charge_at: string | null;
  verified_at: string | null;
  activated_at: string | null;
  last_checked_at: string | null;
  created_at: string;
}

const iso = (value: Date | null) => (value ? value.toISOString() : null);

export function serializeAppDomain(row: AppDomainRow, cnameTarget = domainCnameTarget()): AppDomainView {
  const ownership = ownershipRecord(row.hostname, row.verificationToken);
  const proven = row.status === 'connecting' || row.status === 'active' || row.verifiedAt !== null;
  return {
    domain_id: row.domainId,
    hostname: row.hostname,
    status: row.status,
    url: `https://${row.hostname}`,
    message: row.lastError ?? defaultMessage(row),
    dns_records: [
      { type: 'TXT', name: ownership.name, value: ownership.value, purpose: 'ownership', done: proven },
      { type: 'CNAME', name: row.hostname, value: cnameTarget ?? '', purpose: 'routing', done: row.status === 'active' },
    ],
    credits_per_month: APP_DOMAIN_CREDITS_PER_MONTH,
    next_charge_at: iso(row.nextChargeAt),
    verified_at: iso(row.verifiedAt),
    activated_at: iso(row.activatedAt),
    last_checked_at: iso(row.lastCheckedAt),
    created_at: row.createdAt.toISOString(),
  };
}

function defaultMessage(row: AppDomainRow): string | null {
  if (row.status === 'pending') return `Add the TXT record ${ownershipRecord(row.hostname, row.verificationToken).name}, then verify.`;
  if (row.status === 'connecting') return 'Waiting for the CNAME record and the certificate.';
  return null;
}

/* ─── Reads ─────────────────────────────────────────────────────────────── */

export async function listAppDomains(appId: string): Promise<AppDomainRow[]> {
  return db.select().from(appDomains)
    .where(and(eq(appDomains.appId, appId), isNull(appDomains.removedAt)))
    .orderBy(asc(appDomains.createdAt));
}

export async function findAppDomain(appId: string, domainId: string): Promise<AppDomainRow | null> {
  const [row] = await db.select().from(appDomains)
    .where(and(eq(appDomains.appId, appId), eq(appDomains.domainId, domainId), isNull(appDomains.removedAt)))
    .limit(1);
  return row ?? null;
}

/** The active custom hostnames of each App, for the App payload. */
export async function activeDomainsByApp(appIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (appIds.length === 0) return out;
  const rows = await db.select({ appId: appDomains.appId, hostname: appDomains.hostname })
    .from(appDomains)
    .where(and(inArray(appDomains.appId, appIds), eq(appDomains.status, 'active'), isNull(appDomains.removedAt)))
    .orderBy(asc(appDomains.createdAt));
  for (const row of rows) out.set(row.appId, [...(out.get(row.appId) ?? []), row.hostname]);
  return out;
}

/** Whether this deployment can serve custom domains, and the CNAME target when it can. */
export function appDomainsAvailability(): { available: true; cnameTarget: string } | { available: false; reason: string } {
  const target = domainCnameTarget();
  if (!domainEdge() || !target) {
    return { available: false, reason: 'Custom domains are not set up on this Kortix deployment.' };
  }
  return { available: true, cnameTarget: target };
}

/* ─── Add ───────────────────────────────────────────────────────────────── */

/**
 * Store `input` as a pending domain of `app`. The same hostname on the same App
 * answers the existing domain (`created: false`).
 */
export async function addAppDomain(input: { app: AppRow; hostname: string; userId: string | null }): Promise<{ row: AppDomainRow; created: boolean }> {
  const availability = appDomainsAvailability();
  if (!availability.available) throw new AppDomainError('app_domains_unavailable', availability.reason, 503);
  if (input.app.externalUrl) {
    throw new AppDomainError('app_capability_unsupported', 'An external App is hosted elsewhere: connect the domain where it is hosted.', 409);
  }
  const checked = normalizeCustomHostname(input.hostname);
  if (!checked.ok) throw new AppDomainError(checked.code, checked.message, 400);
  const hostname = checked.hostname;

  const claims = await db.select().from(appDomains).where(eq(appDomains.hostname, hostname));
  const own = claims.find((claim) => claim.appId === input.app.appId);
  if (own?.removedAt) {
    throw new AppDomainError('app_domain_removing', `${hostname} is being removed from this App. Add it again in a few minutes.`, 409);
  }
  if (own) return { row: own, created: false };
  // Only a proven domain holds its hostname; another App's unproven claim does not.
  if (claims.some((claim) => held(claim.status))) {
    throw new AppDomainError('app_domain_taken', `${hostname} is already connected to another App. Remove it there first.`, 409);
  }
  try {
    // The caps bound one account's share of the zone's Worker routes. Adds of
    // one account wait for each other, so adds sent at once cannot all read
    // the same count. A removed row counts until it is deleted: until then its
    // route may still be on the zone.
    const row = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`app-domains:${input.app.accountId}`}, 0))`);
      const [counts] = await tx.select({
        app: sql<number>`count(*) filter (where ${appDomains.appId} = ${input.app.appId})::int`,
        account: sql<number>`count(*)::int`,
      }).from(appDomains).where(eq(appDomains.accountId, input.app.accountId));
      if ((counts?.app ?? 0) >= MAX_DOMAINS_PER_APP) {
        throw new AppDomainError('app_domain_limit', `An App has at most ${MAX_DOMAINS_PER_APP} custom domains. Remove one first.`, 409);
      }
      if ((counts?.account ?? 0) >= MAX_DOMAINS_PER_ACCOUNT) {
        throw new AppDomainError('app_domain_limit', `An account has at most ${MAX_DOMAINS_PER_ACCOUNT} custom domains across its Apps. Remove one first.`, 409);
      }
      const [inserted] = await tx.insert(appDomains).values({
        appId: input.app.appId,
        projectId: input.app.projectId,
        accountId: input.app.accountId,
        hostname,
        verificationToken: randomBytes(16).toString('hex'),
        createdBy: input.userId,
      }).returning();
      return inserted!;
    });
    return { row, created: true };
  } catch (error) {
    // Two adds of one hostname on this App at once: the unique index keeps one.
    if (!uniqueViolation(error)) throw error;
    const [row] = await db.select().from(appDomains)
      .where(and(eq(appDomains.appId, input.app.appId), eq(appDomains.hostname, hostname)));
    if (!row) throw error;
    return { row, created: false };
  }
}

const held = (status: string) => (SERVING_DOMAIN_STATUSES as readonly string[]).includes(status);

/** Rows one tick checks per batch, and per account in a batch. */
const CHECKS_PER_TICK = 100;
const CHECKS_PER_ACCOUNT_PER_TICK = 5;

/**
 * The open domains of live Apps that one tick checks: the longest unchecked
 * first, at most 5 of one account, so no account fills the batch. A row never
 * checked sorts by when it was added, so adding rows never jumps the queue.
 */
async function openBatch(where: SQL): Promise<AppDomainRow[]> {
  const due = sql`coalesce(${appDomains.lastCheckedAt}, ${appDomains.createdAt})`;
  const ranked = db.select({
    domainId: appDomains.domainId,
    due: sql<Date>`${due}`.as('due'),
    rank: sql<number>`row_number() over (partition by ${appDomains.accountId} order by ${due})`.as('rank'),
  }).from(appDomains)
    .innerJoin(apps, eq(apps.appId, appDomains.appId))
    .where(and(isNull(apps.deletedAt), isNull(appDomains.removedAt), where))
    .as('ranked');
  const picked = await db.select({ domainId: ranked.domainId }).from(ranked)
    .where(lte(ranked.rank, CHECKS_PER_ACCOUNT_PER_TICK))
    .orderBy(asc(ranked.due))
    .limit(CHECKS_PER_TICK);
  if (picked.length === 0) return [];
  return db.select().from(appDomains)
    .where(inArray(appDomains.domainId, picked.map((row) => row.domainId)))
    .orderBy(asc(sql`coalesce(${appDomains.lastCheckedAt}, ${appDomains.createdAt})`));
}

/** Whether any domain holds this hostname: it is `connecting` or `active`. */
async function hostnameHeld(hostname: string): Promise<boolean> {
  const [holder] = await db.select({ domainId: appDomains.domainId }).from(appDomains)
    .where(and(eq(appDomains.hostname, hostname), inArray(appDomains.status, [...SERVING_DOMAIN_STATUSES])))
    .limit(1);
  return Boolean(holder);
}

/** Whether another App's domain holds this hostname: it is `connecting` or `active`. */
async function heldElsewhere(row: Pick<AppDomainRow, 'domainId' | 'hostname'>): Promise<boolean> {
  const [holder] = await db.select({ domainId: appDomains.domainId }).from(appDomains)
    .where(and(
      eq(appDomains.hostname, row.hostname),
      ne(appDomains.domainId, row.domainId),
      inArray(appDomains.status, [...SERVING_DOMAIN_STATUSES]),
    ))
    .limit(1);
  return holder !== undefined;
}

/**
 * Take this domain's hostname off the edge, unless another App's domain holds
 * it. The edge knows a hostname by name alone (one environment's attach
 * answers the existing custom hostname), so a detach for a row that does not
 * hold the hostname would remove the holder's route and certificate.
 */
async function detachOwn(row: Pick<AppDomainRow, 'domainId' | 'hostname' | 'edgeHostnameId'>, edge: DomainEdge): Promise<void> {
  if (await heldElsewhere(row)) {
    logger.warn('[app-domains] detach skipped: another App holds the hostname', { domainId: row.domainId });
    return;
  }
  await edge.detach(row.hostname, row.edgeHostnameId);
}
const takenMessage = (hostname: string) =>
  `${hostname} is connected to another App, whose owner proved it first. It must be removed there before this App can use it.`;

/** Why an account cannot pay for a domain, or null when it can. */
export type DomainFunding = (accountId: string) => Promise<string | null>;

/** The check App runtimes pass to run (limits.ts). Billing off: every account can pay. */
export const appDomainFunding: DomainFunding = async (accountId) => {
  if (!billingOn()) return null;
  try {
    await assertAppAccountFunded(accountId);
    return null;
  } catch (error) {
    if (error instanceof AppAccountUnfundedError) return error.message;
    throw error;
  }
};

/* ─── Check ─────────────────────────────────────────────────────────────── */

export interface DomainCheckDeps {
  dns?: DnsLookup;
  edge?: DomainEdge | null;
  charge?: typeof chargeAppDomainPeriod;
  funded?: DomainFunding;
  now?: Date;
  /** A check a person or agent asked for: attaches and status reads spend the account's edge budget. */
  budgeted?: boolean;
}

/**
 * Move a domain as far along as its DNS and the edge allow, and store where it
 * is. `force` skips the 10-second reuse of the last answer.
 */
export async function checkAppDomain(row: AppDomainRow, deps: DomainCheckDeps = {}, force = false): Promise<AppDomainRow> {
  const now = deps.now ?? new Date();
  if (row.removedAt) return row;
  if (!force && checkedRecently(row, now)) return row;
  const anyEdge = deps.edge === undefined ? domainEdge() : deps.edge;
  if (!anyEdge) throw new AppDomainError('app_domains_unavailable', 'Custom domains are not set up on this Kortix deployment.', 503);
  // A check someone asked for spends the account's edge budget on attaches and
  // status reads. The worker's checks never wait for it: they are bounded by
  // the rows one tick reads, and they move a serving domain to `active`, where
  // its charge starts. Enforcement (a detach, the status read past the connect
  // deadline) never waits for it either.
  const edge = deps.budgeted ? budgetedEdge(anyEdge, row.accountId, now) : anyEdge;
  const dns = deps.dns ?? dohDnsLookup();
  const target = domainCnameTarget();
  let patch: Partial<AppDomainRow>;
  try {
    patch = await nextState(row, { dns, edge, enforce: anyEdge, target, now, funded: deps.funded ?? appDomainFunding });
  } catch (error) {
    // The account's edge budget refused the check: nothing was checked, so
    // nothing is stored, and the worker's next check is not delayed by it.
    if (edgeBusy(error)) return row;
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof DomainEdgeError && error.code === 'app_domain_taken') {
      patch = { status: 'failed', lastError: message };
    } else {
      // DNS or the edge did not answer: keep the state, say what failed, retry later.
      patch = { lastError: unfinished(row, error) };
    }
  }
  // A removed domain takes no new state: its removal decides what leaves the edge.
  const current = and(eq(appDomains.domainId, row.domainId), isNull(appDomains.removedAt));
  let updated: AppDomainRow | undefined;
  let lost = false;
  try {
    [updated] = await db.update(appDomains)
      .set({ ...patch, lastCheckedAt: now, updatedAt: now })
      .where(current)
      .returning();
  } catch (error) {
    if (!uniqueViolation(error)) throw error;
    // Another App proved the hostname between this check's read and its write.
    // The edge hostname is that App's now (one environment's attach answers the
    // same one): never detach it.
    lost = true;
    [updated] = await db.update(appDomains)
      .set({ status: 'failed', edgeHostnameId: null, lastError: takenMessage(row.hostname), lastCheckedAt: now, updatedAt: now })
      .where(current)
      .returning();
  }
  if (!updated) {
    // Removed while this check ran: the removal read the row before this check
    // put it on the edge, so this check takes it off again.
    if (!lost && patch.status && held(patch.status)) {
      await detachOwn({ ...row, edgeHostnameId: patch.edgeHostnameId ?? row.edgeHostnameId }, anyEdge).catch((error: unknown) => {
        logger.warn('[app-domains] detach after a removal failed', { domainId: row.domainId, error: error instanceof Error ? error.message : String(error) });
      });
    }
    throw new AppDomainError('app_domain_not_found', 'The domain was removed.', 404);
  }
  // Charged only once the domain is stored active: a check that lost its write charges nothing.
  if (updated.status === 'active' && row.status !== 'active') {
    const billing = await startBilling(updated, now, deps.charge ?? chargeAppDomainPeriod);
    [updated] = await db.update(appDomains)
      .set({ ...billing, updatedAt: now })
      .where(eq(appDomains.domainId, row.domainId))
      .returning();
    if (!updated) throw new AppDomainError('app_domain_not_found', 'The domain was removed.', 404);
  }
  if (updated.status !== row.status) forgetCustomDomain(row.hostname);
  return updated;
}

/** The `lastError` of a check that DNS or the edge did not let finish. */
function unfinished(row: Pick<AppDomainRow, 'domainId'>, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  logger.warn('[app-domains] check failed', { domainId: row.domainId, error: message });
  return `The check could not finish: ${message}. It retries in a few minutes.`;
}

/** The edges a check uses: `edge` spends the account's budget; `enforce` never waits for it. */
type CheckEdges = { dns: DnsLookup; edge: DomainEdge; enforce: DomainEdge; target: string | null };

async function nextState(
  row: AppDomainRow,
  ctx: CheckEdges & { now: Date; funded: DomainFunding },
): Promise<Partial<AppDomainRow>> {
  const { dns, edge, now } = ctx;
  if (row.status === 'pending' || row.status === 'failed') {
    if (await heldElsewhere(row)) return { status: 'failed', lastError: takenMessage(row.hostname) };
    if (!(await ownershipProven(dns, row.hostname, row.verificationToken))) {
      const record = ownershipRecord(row.hostname, row.verificationToken);
      return {
        status: row.status === 'failed' ? 'failed' : 'pending',
        lastError: `The TXT record ${record.name} with the value ${record.value} was not found yet. DNS changes can take a few minutes to appear.`,
      };
    }
    const unpaid = await ctx.funded(row.accountId);
    if (unpaid) return { lastError: `${unpaid} Add credits, then verify again.` };
    const { edgeHostnameId } = await edge.attach(row.hostname);
    // verifiedAt: when ownership was last proven, and where the 14-day connect deadline starts.
    const attached = { status: 'connecting' as const, edgeHostnameId, verifiedAt: now, lastError: null };
    try {
      return { ...attached, ...(await afterAttach({ ...row, ...attached }, ctx)) };
    } catch (error) {
      // The edge holds the hostname now: store that, so a removal or the next
      // check finds it there, whatever stopped the read after the attach.
      return { ...attached, lastError: unfinished(row, error) };
    }
  }
  if (row.status === 'connecting') {
    const connectedFor = now.getTime() - (row.verifiedAt ?? row.createdAt).getTime();
    const late = connectedFor > CONNECT_DEADLINE_MS;
    const next = await afterAttach(row, late ? { ...ctx, edge: ctx.enforce } : ctx);
    if (next.status !== 'connecting' || !late) return next;
    await detachOwn(row, ctx.enforce);
    return {
      status: 'failed',
      edgeHostnameId: null,
      lastError: `${row.hostname} did not point at Kortix within 14 days, so it was disconnected. Add the CNAME record, then verify again.`,
    };
  }
  // Active: the edge keeps serving; a DNS change shows as a message only.
  const serving = await servingState(row, ctx);
  return { lastError: serving.state === 'active' ? null : serving.message };
}

/** A domain on the edge: active, still connecting, or failed (and then taken off the edge). */
async function afterAttach(
  row: Pick<AppDomainRow, 'domainId' | 'hostname' | 'edgeHostnameId'>,
  ctx: CheckEdges,
): Promise<Partial<AppDomainRow>> {
  const serving = await servingState(row, ctx);
  if (serving.state === 'active') return { status: 'active', lastError: null };
  if (serving.state === 'connecting') return { status: 'connecting', lastError: serving.message };
  // A failed domain is off the edge, so it costs nothing; verifying again reconnects it.
  await detachOwn(row, ctx.enforce);
  return { status: 'failed', edgeHostnameId: null, lastError: `${serving.message} Fix it, then verify again.` };
}

type ServingState = { state: 'active' } | { state: 'connecting' | 'failed'; message: string };

/** Whether the edge serves the hostname over HTTPS; otherwise what is missing. */
async function servingState(
  row: Pick<AppDomainRow, 'hostname' | 'edgeHostnameId'>,
  ctx: { dns: DnsLookup; edge: DomainEdge; target: string | null },
): Promise<ServingState> {
  const routed = ctx.target ? await pointsAtTarget(ctx.dns, row.hostname, ctx.target) : false;
  if (ctx.edge.kind === 'direct') {
    // No edge to ask: the DNS check decides, and Caddy issues the certificate on the first request.
    return routed ? { state: 'active' } : { state: 'connecting', message: cnameMessage(row.hostname, ctx.target) };
  }
  const edge = await ctx.edge.status(row.hostname, row.edgeHostnameId);
  if (edge.state === 'active') return { state: 'active' };
  if (edge.state === 'failed') return { state: 'failed', message: edge.detail };
  return { state: 'connecting', message: routed ? edge.detail ?? 'Issuing the certificate.' : cnameMessage(row.hostname, ctx.target) };
}

function cnameMessage(hostname: string, target: string | null): string {
  return `Point ${hostname} at ${target ?? 'Kortix'} with a CNAME record (for a root domain: an ALIAS, ANAME or flattened CNAME record).`;
}

/* ─── Billing ───────────────────────────────────────────────────────────── */

function billingOn(): boolean {
  return config.KORTIX_BILLING_INTERNAL_ENABLED && !creditGateExemptEnv();
}

/** Charge one 30-day period of a domain, once: the wallet key is the domain and the period. */
export async function chargeAppDomainPeriod(input: { accountId: string; domainId: string; hostname: string; period: number }): Promise<void> {
  if (!billingOn()) return;
  await settleAndCheckAutoTopup({
    accountId: input.accountId,
    amount: APP_DOMAIN_MONTHLY_PRICE_USD,
    description: `App custom domain ${input.hostname}, 30 days`,
    kind: 'usage',
    key: { request: `app-domain:${input.domainId}:${input.period}` },
  });
}

/** The first period, charged when the domain first serves. A failed charge retries in the worker. */
async function startBilling(row: AppDomainRow, now: Date, charge: typeof chargeAppDomainPeriod): Promise<Partial<AppDomainRow>> {
  const first: Partial<AppDomainRow> = { activatedAt: row.activatedAt ?? now };
  if (row.nextChargeAt) return first;
  try {
    await charge({ accountId: row.accountId, domainId: row.domainId, hostname: row.hostname, period: row.chargedPeriods });
    return { ...first, chargedPeriods: row.chargedPeriods + 1, nextChargeAt: new Date(now.getTime() + DOMAIN_CHARGE_PERIOD_MS) };
  } catch (error) {
    logger.warn('[app-domains] first charge failed', { domainId: row.domainId, error: error instanceof Error ? error.message : String(error) });
    return { ...first, nextChargeAt: now };
  }
}

/**
 * Charge every active domain whose period came. Returns how many periods were
 * charged. A domain whose account cannot pay is taken off the edge instead,
 * like an App runtime (idle-reaper.ts): `failed`, no next charge.
 */
export async function chargeDueAppDomains(
  now = new Date(),
  charge = chargeAppDomainPeriod,
  deps: { edge?: DomainEdge | null; funded?: DomainFunding } = {},
): Promise<number> {
  const edge = deps.edge === undefined ? domainEdge() : deps.edge;
  const funded = deps.funded ?? appDomainFunding;
  // One funding check per account per pass, however many domains it has.
  const verdicts = new Map<string, Promise<string | null>>();
  const due = await db.select().from(appDomains)
    .where(and(
      eq(appDomains.status, 'active'),
      isNull(appDomains.removedAt),
      isNotNull(appDomains.nextChargeAt),
      lte(appDomains.nextChargeAt, now),
    ))
    .limit(500);
  let charged = 0;
  for (const row of due) {
    try {
      let verdict = verdicts.get(row.accountId);
      if (!verdict) verdicts.set(row.accountId, verdict = funded(row.accountId));
      const unpaid = await verdict;
      if (unpaid) {
        await disconnectUnpaid(row, unpaid, edge, now);
        continue;
      }
    } catch (error) {
      logger.warn('[app-domains] funding check failed', { domainId: row.domainId, error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    try {
      await charge({ accountId: row.accountId, domainId: row.domainId, hostname: row.hostname, period: row.chargedPeriods });
    } catch (error) {
      // The next tick retries: the wallet key makes the retry safe.
      logger.warn('[app-domains] charge failed', { domainId: row.domainId, error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    const base = Math.max(row.nextChargeAt!.getTime(), now.getTime() - DOMAIN_CHARGE_PERIOD_MS);
    await db.update(appDomains)
      .set({ chargedPeriods: row.chargedPeriods + 1, nextChargeAt: new Date(base + DOMAIN_CHARGE_PERIOD_MS), updatedAt: now })
      .where(and(eq(appDomains.domainId, row.domainId), eq(appDomains.chargedPeriods, row.chargedPeriods)));
    charged++;
  }
  return charged;
}

/** A renewal the account cannot pay: off the edge, `failed`, and no charge until it is verified again. */
async function disconnectUnpaid(row: AppDomainRow, reason: string, edge: DomainEdge | null, now: Date): Promise<void> {
  // Enforcement never waits for the account's edge budget: the account must not
  // keep an unpaid domain served by spending it.
  if (edge) await detachOwn(row, edge);
  await db.update(appDomains)
    .set({
      status: 'failed',
      edgeHostnameId: null,
      nextChargeAt: null,
      lastError: `${row.hostname} was disconnected because its 30-day renewal could not be paid: ${reason} Add credits, then verify again.`,
      updatedAt: now,
    })
    .where(and(eq(appDomains.domainId, row.domainId), eq(appDomains.chargedPeriods, row.chargedPeriods)));
  forgetCustomDomain(row.hostname);
  logger.warn('[app-domains] domain disconnected: its account cannot pay', { domainId: row.domainId });
}

const edgeBusy = (error: unknown) => error instanceof DomainEdgeError && error.code === 'app_domain_edge_busy';

const checkedRecently = (row: AppDomainRow, now: Date) =>
  row.lastCheckedAt !== null && now.getTime() - row.lastCheckedAt.getTime() < RECHECK_AFTER_MS;

// replica-local: each process gives an account its own budget of asked-for checks.
const userChecks = new TokenBucketRateLimiter('app_domain_checks');

/**
 * A check a person or agent asked for (add, verify). It spends the account's
 * budget, so one account cannot use up the Cloudflare token every account
 * shares. Past the budget, or within 10 s of the last check, the domain
 * answers as last checked.
 */
export async function checkAppDomainNow(row: AppDomainRow, deps: DomainCheckDeps = {}): Promise<AppDomainRow> {
  if (row.removedAt || checkedRecently(row, deps.now ?? new Date())) return row;
  if (!userChecks.check(row.accountId, USER_CHECKS_PER_ACCOUNT).allowed) return row;
  return checkAppDomain(row, { ...deps, budgeted: true });
}

/* ─── Remove ────────────────────────────────────────────────────────────── */

/**
 * Remove a domain: it stops serving and billing at once, then leaves the edge.
 * When the edge does not answer, the row stays marked removed and keeps its
 * hostname, so no other App can take it, until the worker's next tick
 * finishes the detach.
 */
export async function requestAppDomainRemoval(row: AppDomainRow, edge: DomainEdge | null = domainEdge(), now = new Date()): Promise<void> {
  await db.update(appDomains)
    .set({ removedAt: now, nextChargeAt: null, updatedAt: now })
    .where(and(eq(appDomains.domainId, row.domainId), isNull(appDomains.removedAt)));
  forgetCustomDomain(row.hostname);
  try {
    await removeAppDomain(row, edge, now);
  } catch (error) {
    logger.warn('[app-domains] removal left for the worker', { domainId: row.domainId, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Take the hostname off the edge, then delete the row. Billing stops with the
 * row. The detach never waits for the account's edge budget: an account
 * cannot keep its own removals on the zone, and each detach follows an attach
 * that was budgeted.
 */
export async function removeAppDomain(row: AppDomainRow, edge: DomainEdge | null = domainEdge(), now = new Date()): Promise<void> {
  // Only a domain that holds its hostname now has anything on the edge: every
  // move out of `connecting` or `active` took it off already, and a claim that
  // lost never had it. Read the status now, not the caller's copy.
  const [current] = await db.update(appDomains)
    .set({ removedAt: sql`coalesce(${appDomains.removedAt}, ${now.toISOString()}::timestamptz)`, nextChargeAt: null })
    .where(eq(appDomains.domainId, row.domainId))
    .returning({ status: appDomains.status, edgeHostnameId: appDomains.edgeHostnameId });
  const holds = Boolean(current && held(current.status));
  if (holds && edge) await detachOwn({ ...row, edgeHostnameId: current!.edgeHostnameId }, edge);
  await db.transaction(async (tx) => {
    // Off the edge now: release the row, so its delete queues nothing
    // (app_domains_queue_edge_release). With no edge set up, a row that holds
    // its hostname is deleted holding it, and the queue keeps it for later.
    if (holds && edge) await tx.update(appDomains).set({ status: 'failed' }).where(eq(appDomains.domainId, row.domainId));
    await tx.delete(appDomains).where(eq(appDomains.domainId, row.domainId));
  });
  forgetCustomDomain(row.hostname);
}

/* ─── The worker tick ───────────────────────────────────────────────────── */

/**
 * One pass of worker/jobs/app-domains.ts: remove the domains of deleted Apps,
 * finish the removals the edge did not answer, take off the edge the hostnames
 * a cascade deleted, check the domains still on their way, and charge the
 * periods that came.
 */
export async function runAppDomainsTick(now = new Date(), deps: DomainCheckDeps = {}): Promise<{ removed: number; checked: number; charged: number }> {
  const edge = deps.edge === undefined ? domainEdge() : deps.edge;
  let removed = 0;
  const orphaned = await db.select({ domain: appDomains }).from(appDomains)
    .innerJoin(apps, eq(apps.appId, appDomains.appId))
    .where(or(isNotNull(apps.deletedAt), isNotNull(appDomains.removedAt)))
    .limit(100);
  for (const { domain } of orphaned) {
    try {
      await removeAppDomain(domain, edge, now);
      removed++;
    } catch (error) {
      logger.warn('[app-domains] cleanup failed', { domainId: domain.domainId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // Hostnames a cascade deleted with their rows (an account, workspace or App
  // deleted outright), still on the edge. Enforcement: never budgeted, and at
  // most one per domain that was attached.
  if (edge) {
    const releases = await db.select().from(appDomainEdgeReleases).orderBy(asc(appDomainEdgeReleases.createdAt)).limit(100);
    for (const release of releases) {
      try {
        // Another App may hold the hostname again by now: the edge hostname is its.
        if (!(await hostnameHeld(release.hostname))) await edge.detach(release.hostname, release.edgeHostnameId);
        await db.delete(appDomainEdgeReleases).where(eq(appDomainEdgeReleases.releaseId, release.releaseId));
        removed++;
      } catch (error) {
        logger.warn('[app-domains] edge release failed', { releaseId: release.releaseId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  let checked = 0;
  if (edge) {
    const pendingSince = new Date(now.getTime() - PENDING_AUTO_CHECK_MS);
    // Two batches, so pending rows, which cost an account nothing to add, never
    // keep a serving `connecting` domain from going active (and charged) or
    // from its 14-day deadline. `connecting` rows each hold a Worker route, so
    // the zone's route pool bounds them.
    const open = [
      ...(await openBatch(eq(appDomains.status, 'connecting'))),
      ...(await openBatch(and(eq(appDomains.status, 'pending'), gt(appDomains.createdAt, pendingSince))!)),
    ];
    for (const domain of open) {
      // Forced: a person's check a few seconds ago never stands in for the
      // worker's, the one that moves a serving domain to `active` and charges it.
      await checkAppDomain(domain, { ...deps, edge, now }, true).catch((error: unknown) => {
        logger.warn('[app-domains] check failed', { domainId: domain.domainId, error: error instanceof Error ? error.message : String(error) });
      });
      checked++;
    }
  }

  const charged = await chargeDueAppDomains(now, deps.charge ?? chargeAppDomainPeriod, { edge, funded: deps.funded });
  return { removed, checked, charged };
}
