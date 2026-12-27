/**
 * The Browser connector: each account of `kortix_browser` is one Platinum saved
 * profile (./platinum.ts), a signed-in web identity a person names ("LinkedIn
 * (alice@acme)"). Kortix keeps its sign-in page, state and lease here
 * (`kortix.browser_accounts`).
 *
 *   person  createBrowserAccount → startConnect (live view) → completeConnect | cancelConnect
 *           deleteBrowserAccount
 *   agent   createForCaller (the same createBrowserAccount, for its session's person)
 *           openForCaller → closeForCaller, statusForCaller, reportSignedOut
 *   worker  sweepBrowserAccounts (./sweep.ts): ended leases, gone browsers, removed accounts
 *
 * One browser per account at a time (./lease.ts). Every browser Kortix opens
 * is one `browser_account_runs` row and one compute window (./usage.ts).
 */
import { and, eq, gte, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { workspaceSettingsPath } from '@kortix/shared/workspace-settings';
import { browserAccountRuns, browserAccounts, connectorConnections, connectors } from '@kortix/db';
import { accountDataBoundary } from '../../../accounts/data-boundary-core';
import { checkBillingAdmission } from '../../../billing/services/billing-gate';
import { config } from '../../../config';
import { logger } from '../../../lib/logger';
import { sandboxOwnershipMarker } from '../../../platform/sandbox-ownership';
import { resolveSessionPersonalOwner } from '../../../projects/surface';
import { db } from '../../../shared/db';
import { isUniqueViolation } from '../../../shared/postgres-errors';
import { accountKeyOfWorkspace } from '../../../workspaces/rows';
import { connectConnection, revokeConnections } from '../../connection-status';
import { upsertConnectorInManifest } from '../../manifest-crud';
import { KORTIX_AGENT_SLUGS, KORTIX_AGENT_TITLES, kortixAgentMcpUrl, kortixAgentServiceForUrl } from '../host';
import { ensureKortixAgentAccount } from '../provision';
import { CAPTCHA_CREATE_FIELD } from './captcha';
import { notifyBrowserRequestEnded } from './handoff';
import { CONNECT_LEASE_MINUTES, agentLeaseMinutes, decideLease, holderFor, type LeaseKind } from './lease';
import { placeNextToBoxes } from './placement';
import * as platinum from './platinum';
import { migrateLegacyProxyRow, openProxyCredentials, sealProxyCredentials } from './proxy-credentials';
import {
  type BrowserSettings,
  browserCreateFields,
  type CustomProxyCredentials,
  DEFAULT_BROWSER_SETTINGS,
  identityChanges,
  parseBrowserSettings,
  settingsFromStored,
  settingsToStored,
} from './settings';
import { defaultAccountLabel, parseSiteUrl } from './site';
import { type BrowserAccountUsage, meterBrowserAlive, meterBrowserClosed, meterBrowserOpened, meterBrowserPaused, usageForAccounts } from './usage';

/** A refusal a person or an agent can act on: `code` is stable, `message` says what to do. */
export class BrowserAccountError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'BrowserAccountError';
  }
}

type AccountRow = typeof browserAccounts.$inferSelect;
type ConnectionRow = typeof connectorConnections.$inferSelect;

export interface BrowserCaller {
  sessionId: string | null;
  userId: string | null;
  /** The call came while a platform operator acts as the customer (the gateway refuses the writes first). */
  actingAs?: boolean;
}

/** A Browser account as a person's UI reads it. No Platinum id, no link, no cookie. */
export interface BrowserAccountView {
  connection_id: string;
  label: string;
  owner_type: string;
  owner_id: string | null;
  site: { origin: string; host: string; start_url: string };
  country: string;
  /** The browser settings every open applies (./settings.ts). A custom proxy shows its server only. */
  settings: BrowserSettings;
  state: 'connecting' | 'connected' | 'signed_out';
  state_reason: string | null;
  in_use: { by: LeaseKind; until: string; holder_is_you: boolean } | null;
  usage: BrowserAccountUsage;
  last_saved_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

/**
 * The sign-in window's state for the person: `ready` with this person's live
 * link, or `starting` while Platinum starts the browser (a cold start can take
 * a minute). Calling connect again re-asks for the same browser.
 */
export type ConnectLink =
  | { status: 'ready'; live_url: string; expires_at: string }
  /** `preparing_region`: the browser is being prepared in the workspace's region (its first use there). */
  | { status: 'starting'; retry_after_ms: number; preparing_region?: true }
  /** A blank profile has no site to sign in to: it is connected already. */
  | { status: 'not_needed' };

/** The origin and start page of a blank profile (an account with no site). */
const BLANK_SITE = 'about:blank';

/** A sign-in browser's hard stop, a few minutes past its lease. */
const CONNECT_MAX_MINUTES = CONNECT_LEASE_MINUTES + 5;
/** An agent browser's hard stop: the account's longest lease, plus a margin for the sweep. */
const AGENT_STOP_MARGIN_MINUTES = 10;
/** How long a person's request waits for a starting browser: under the API's 25 s request deadline. */
const CONNECT_WAIT_MS = 14_000;
/** How long an agent's open waits before it answers `browser_account_starting`. */
const AGENT_WAIT_MS = 45_000;
/** How long an agent's open keeps asking while the browser template is copied to the region (platinum.ts replicating). */
const AGENT_REPLICATING_BUDGET_MS = 30_000;
/** Navigating the sign-in page is best effort: the person can type the address. */
const OPEN_PAGE_WAIT_MS = 5_000;

// ─── rows ────────────────────────────────────────────────────────────────────

async function loadAccount(projectId: string, connectionId: string): Promise<{ row: AccountRow; connection: ConnectionRow }> {
  const [found] = await db
    .select({ row: browserAccounts, connection: connectorConnections })
    .from(browserAccounts)
    .innerJoin(connectorConnections, eq(connectorConnections.connectionId, browserAccounts.connectionId))
    .where(and(eq(browserAccounts.projectId, projectId), eq(browserAccounts.connectionId, connectionId)))
    .limit(1);
  if (!found || found.connection.status === 'revoked') {
    throw new BrowserAccountError(404, 'browser_account_not_found', 'No such Browser account in this workspace.');
  }
  return found;
}

async function updateAccount(browserAccountId: string, set: Partial<typeof browserAccounts.$inferInsert>): Promise<AccountRow> {
  const [row] = await db
    .update(browserAccounts)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(browserAccounts.browserAccountId, browserAccountId))
    .returning();
  return row!;
}

const NO_USAGE: BrowserAccountUsage = { seconds: 0, proxy_bytes: 0 };

/** The account's browser settings, whole (missing keys take their defaults). */
export function accountSettings(row: Pick<AccountRow, 'country' | 'settings'>): BrowserSettings {
  return settingsFromStored(row.country, row.settings);
}

function view(row: AccountRow, connection: ConnectionRow, viewerHolder: string | null, usage: BrowserAccountUsage, now = new Date()): BrowserAccountView {
  const site = parseSiteUrl(row.startUrl);
  const leased = row.leaseExpiresAt && row.leaseExpiresAt > now && row.leaseHolder;
  return {
    connection_id: connection.connectionId,
    label: connection.label,
    owner_type: connection.ownerType,
    owner_id: connection.ownerId,
    site: { origin: row.siteOrigin, host: site.ok ? site.host : row.siteOrigin.replace(/^https:\/\//, ''), start_url: row.startUrl },
    country: row.country,
    settings: accountSettings(row),
    state: row.state,
    state_reason: row.stateReason,
    in_use: leased
      ? { by: row.leaseKind ?? 'agent', until: row.leaseExpiresAt!.toISOString(), holder_is_you: viewerHolder !== null && row.leaseHolder === viewerHolder }
      : null,
    usage,
    last_saved_at: row.lastSavedAt?.toISOString() ?? null,
    last_used_at: row.lastUsedAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
  };
}

async function viewOne(row: AccountRow, connection: ConnectionRow, viewerHolder: string | null): Promise<BrowserAccountView> {
  const usage = (await usageForAccounts([row.browserAccountId])).get(row.browserAccountId) ?? NO_USAGE;
  return view(row, connection, viewerHolder, usage);
}

/** The Kortix page where a person signs an account in again. */
export function personUrl(projectId: string, connectionId: string): string {
  const base = (config.FRONTEND_URL || '').replace(/\/+$/, '');
  return `${base}${workspaceSettingsPath(projectId, 'connectors')}/kortix/${KORTIX_AGENT_SLUGS.browser.replace(/_/g, '-')}?browser_account=${connectionId}`;
}

/** Kortix ids only (no PII): Platinum's own usage can be split per workspace. */
function platinumMetadata(row: Pick<AccountRow, 'accountId' | 'projectId' | 'browserAccountId'>, extra: Record<string, string> = {}): Record<string, string> {
  return { kortix_workspace: row.accountId, kortix_project: row.projectId, kortix_browser_account: row.browserAccountId, ...extra };
}

// ─── the connector ─────────────────────────────────────────────────────────

async function findBrowserConnector(projectId: string): Promise<{ connectorId: string; slug: string } | null> {
  const rows = await db
    .select({ connectorId: connectors.connectorId, slug: connectors.slug, providerType: connectors.providerType, config: connectors.config })
    .from(connectors)
    .where(eq(connectors.projectId, projectId));
  const row = rows.find((r) => r.providerType === 'mcp' && kortixAgentServiceForUrl(String((r.config as { url?: unknown } | null)?.url ?? '')) === 'browser');
  return row ? { connectorId: row.connectorId, slug: row.slug } : null;
}

/**
 * The Browser connector in the workspace: written to kortix.yaml like a catalog
 * install (sync materializes it), with no account. Idempotent. Never throws:
 * callers that need the connector use {@link ensureBrowserConnector}.
 */
export async function installKortixBrowser(projectId: string, accountId: string): Promise<void> {
  try {
    if (await findBrowserConnector(projectId)) return;
    const result = await upsertConnectorInManifest(projectId, accountId, {
      slug: KORTIX_AGENT_SLUGS.browser.replace(/_/g, '-'),
      name: KORTIX_AGENT_TITLES.browser,
      provider: 'mcp',
      url: kortixAgentMcpUrl('browser'),
      create_only: true,
    });
    if (!result.ok) logger.warn('[browser-connector] install failed', { projectId, error: result.error });
  } catch (error) {
    logger.warn('[browser-connector] install failed', { projectId, error: error instanceof Error ? error.message : String(error) });
  }
}

export async function ensureBrowserConnector(projectId: string, accountId: string): Promise<{ connectorId: string; slug: string }> {
  const found = await findBrowserConnector(projectId);
  if (found) return found;
  await installKortixBrowser(projectId, accountId);
  const installed = await findBrowserConnector(projectId);
  if (!installed) {
    throw new BrowserAccountError(503, 'browser_connector_unavailable', 'The Browser connector could not be added to this workspace. Try again in a minute.');
  }
  return installed;
}

/**
 * A new browser spends compute and proxy bytes the workspace pays for, like a
 * sandbox: the same admission gate a session create or wake runs, and the same
 * `402` body (`code` insufficient_credits / subscription_required, `balance`,
 * `billing_state`, `account_id`). A browser already open keeps working. With
 * Kortix billing off (a self-hosted deployment on its own Platinum key) the
 * gate admits and nothing is debited, as for its sandboxes.
 */
export async function requireFunded(accountId: string): Promise<void> {
  const gate = await checkBillingAdmission(accountId);
  if (gate.ok) return;
  throw new BrowserAccountError(402, gate.reason, gate.message, {
    message: gate.message,
    balance: gate.balance,
    has_subscription: gate.hasSubscription,
    billing_state: gate.billingState,
    account_id: accountId,
  });
}

function requireBrowsers(): void {
  if (!platinum.browsersConfigured()) {
    throw new BrowserAccountError(503, 'browser_accounts_unavailable', 'Browser accounts need Platinum, and this deployment has none configured.');
  }
}

// ─── browsers: open and close, with their run and compute window ───────────

/**
 * The account's browser on its profile: created (or, on a retry, found again
 * through the same Idempotency-Key), recorded as a run, metered. Null while
 * Platinum is still starting it: the key stays on the row, and the next call
 * asks for that same browser.
 */
type Opened = { row: AccountRow; browser: platinum.PlatinumBrowser };
/** Still starting: Platinum is on it (`cold`), or copies the browser template to the region first (`preparing_region`). */
type NotYet = { notYet: 'cold' | 'preparing_region'; retryAfterMs: number };
const COLD: NotYet = { notYet: 'cold', retryAfterMs: 3_000 };

async function ensureBrowser(
  row: AccountRow,
  connectionId: string,
  purpose: LeaseKind,
  caller: BrowserCaller,
  waitMs: number,
): Promise<Opened | NotYet> {
  let current = row;
  // The settings as they are now: a change since the last open applies here.
  const settings = accountSettings(current);
  // Chromium next to the session boxes unless the account names a region; its exit stays the account's (./placement.ts).
  // CAPTCHAs solved where Platinum grants it (./captcha.ts); Platinum never moves a profile's exit for one.
  const fields = await placeNextToBoxes(
    { ...browserCreateFields(settings, { purpose, customProxy: await customProxyFor(current, settings) }), ...CAPTCHA_CREATE_FIELD },
    current.projectId,
  );
  if (!current.pendingBrowserKey) {
    const claimed = await claimCreate(current, purpose);
    if (!claimed.pendingBrowserKey) {
      // A concurrent call of the same holder (a dialog asking twice) created the browser first: answer that one.
      const existing = claimed.platinumBrowserId ? await platinum.getBrowser(claimed.platinumBrowserId) : null;
      return existing && platinum.LIVE_BROWSER_STATUSES.has(existing.status) ? { row: claimed, browser: existing } : COLD;
    }
    current = claimed;
  }
  let browser: platinum.PlatinumBrowser;
  try {
    browser = await platinum.createBrowser({
      profileId: current.platinumProfileId!,
      fields,
      maxDurationMinutes: purpose === 'connect' ? CONNECT_MAX_MINUTES : settings.max_minutes + AGENT_STOP_MARGIN_MINUTES,
      metadata: {
        ...platinumMetadata(current, {
          kortix_purpose: purpose,
          ...(caller.sessionId ? { kortix_session: caller.sessionId.slice(0, 512) } : {}),
        }),
        'kortix.managed': await sandboxOwnershipMarker(),
      },
      idempotencyKey: current.pendingBrowserKey!,
      waitMs,
      // A person's sign-in dialog asks again on its own (ConnectLink `starting`); an agent's open waits up to half a minute.
      replicatingBudgetMs: purpose === 'connect' ? 0 : AGENT_REPLICATING_BUDGET_MS,
    });
  } catch (error) {
    if (platinum.replicating(error)) return { notYet: 'preparing_region', retryAfterMs: (error.details.retryAfterS ?? 15) * 1_000 };
    if (platinum.stillStarting(error)) return COLD;
    throw error;
  }
  // Platinum's start time is one round trip; it does not depend on the two writes, so all three run at once.
  const timesRequest = browser.sandbox_id ? platinum.getSandboxTimes(browser.sandbox_id) : Promise.resolve(null);
  timesRequest.catch(() => {});
  const [bound, { run }] = await Promise.all([
    bindCreatedBrowser(current, browser.id, purpose),
    recordBrowserRun({
      browserAccountId: row.browserAccountId,
      accountId: row.accountId,
      projectId: row.projectId,
      sessionId: caller.sessionId,
      userId: caller.userId,
      purpose,
      platinumBrowserId: browser.id,
      platinumSandboxId: browser.sandbox_id ?? null,
    }),
  ]);
  if (!bound) {
    // The lease that started this create ended (or changed hands) while Platinum was creating the browser:
    // binding it would hand another holder's lease a browser it never asked for. Charge it and delete it.
    if (!run.closedAt) await meterBrowserOpened(run, connectionId, platinum.billedFrom(browser, (await timesRequest)?.startedAt ?? null));
    const usage = await platinum.getBrowser(browser.id).then((b) => b?.usage ?? null).catch(() => null);
    await platinum.deleteBrowser(browser.id);
    logger.info('[browser-account] stray browser deleted', { browserId: browser.id, browserAccountId: row.browserAccountId });
    await closeRun(browser.id, 'stray', usage);
    throw new BrowserAccountError(409, LEASE_MOVED_ON, 'The account changed hands while its browser started. Try again.', { lease_moved_on: true });
  }
  const updated = bound;
  // A run already closed (a concurrent cleanup recorded this browser as a stray and deleted it) was charged there.
  if (!run.closedAt) {
    // Platinum bills from the browser's hand-out (platinum.billedFrom), the instant the create answered with it.
    const times = await timesRequest;
    await meterBrowserOpened(run, connectionId, platinum.billedFrom(browser, times?.startedAt ?? null));
  }
  return { row: updated, browser };
}

type RunRow = typeof browserAccountRuns.$inferSelect;

/** `col = value`, or `col IS NULL` when the value is null: the compare of a compare-and-set. */
function sameValue<T>(column: Parameters<typeof eq>[0], value: T | null) {
  return value === null ? isNull(column) : eq(column, value as never);
}

/**
 * Bind a created browser to the account, only while the lease and the create that
 * started it are still the row's: compare-and-set on the create's Idempotency-Key and
 * the lease holder and kind. Null when they changed (the lease ended or moved on).
 */
async function bindCreatedBrowser(started: AccountRow, browserId: string, purpose: LeaseKind): Promise<AccountRow | null> {
  const [bound] = await db
    .update(browserAccounts)
    .set({
      platinumBrowserId: browserId,
      pendingBrowserKey: null,
      ...(purpose === 'agent' ? { lastUsedAt: new Date() } : {}),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(browserAccounts.browserAccountId, started.browserAccountId),
        sameValue(browserAccounts.pendingBrowserKey, started.pendingBrowserKey),
        sameValue(browserAccounts.leaseHolder, started.leaseHolder),
        sameValue(browserAccounts.leaseKind, started.leaseKind),
      ),
    )
    .returning();
  if (bound) return bound;
  // A concurrent call of the same holder asked Platinum for this same browser (the same Idempotency-Key) and bound it first.
  const [now] = await db.select().from(browserAccounts).where(eq(browserAccounts.browserAccountId, started.browserAccountId)).limit(1);
  return now && now.platinumBrowserId === browserId ? now : null;
}

/** The error of a create whose lease was gone when it answered: the lease is another holder's now, so this call must not close it. */
const LEASE_MOVED_ON = 'browser_account_busy';
function leaseMovedOn(error: unknown): boolean {
  return error instanceof BrowserAccountError && error.code === LEASE_MOVED_ON && error.details.lease_moved_on === true;
}


/**
 * The create's Idempotency-Key, claimed with one conditional UPDATE: only a row
 * with no browser and no create in flight takes a new key. A concurrent call
 * that lost finds the winner's key (and so asks Platinum for the same browser)
 * or the winner's browser, never a second browser for the account.
 */
async function claimCreate(row: AccountRow, purpose: LeaseKind): Promise<AccountRow> {
  const [claimed] = await db
    .update(browserAccounts)
    .set({ pendingBrowserKey: `kortix-${purpose}-${row.browserAccountId}-${crypto.randomUUID()}`, updatedAt: new Date() })
    .where(
      and(
        eq(browserAccounts.browserAccountId, row.browserAccountId),
        isNull(browserAccounts.pendingBrowserKey),
        isNull(browserAccounts.platinumBrowserId),
      ),
    )
    .returning();
  if (claimed) return claimed;
  const [now] = await db.select().from(browserAccounts).where(eq(browserAccounts.browserAccountId, row.browserAccountId)).limit(1);
  return now ?? row;
}

/**
 * The run of one Platinum browser: the one already recorded, or a new one.
 * One run per browser, so one compute window and one charge, however many
 * callers race (a create that answers while a lease change records the same
 * browser as a stray): `browser_account_runs_browser_uniq` admits one row per
 * browser id, the insert is an upsert that does nothing on a conflict, and the
 * loser reads the winner's run.
 */
export async function recordBrowserRun(values: typeof browserAccountRuns.$inferInsert): Promise<{ run: RunRow; created: boolean }> {
  const browserId = values.platinumBrowserId;
  if (!browserId) throw new Error('recordBrowserRun: a run is recorded with its Platinum browser id (a session create row is written by ./session.ts)');
  const [run] = await db.insert(browserAccountRuns).values(values).onConflictDoNothing({ target: browserAccountRuns.platinumBrowserId }).returning();
  if (run) return { run, created: true };
  const [existing] = await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.platinumBrowserId, browserId)).limit(1);
  return { run: existing!, created: false };
}

/**
 * A custom proxy's server and credentials, opened from the account's own row for
 * this open. Only this path reads them (./proxy-credentials.ts). A row that still
 * names a legacy project secret is moved onto itself first.
 */
async function customProxyFor(row: AccountRow, settings: BrowserSettings): Promise<CustomProxyCredentials | null> {
  if (settings.proxy !== 'custom' || !settings.custom_proxy) return null;
  const current = row.proxyCredentialsEnc ? row : await migrateLegacyProxyRow(row);
  const credentials = openProxyCredentials(current);
  if (!credentials) {
    throw new BrowserAccountError(
      409,
      'browser_account_proxy_secret_missing',
      'The account’s proxy credentials are missing or unreadable. Set the proxy again in the account’s settings.',
    );
  }
  return credentials;
}

/**
 * Every browser Platinum holds for the account except `keep`: a create nobody
 * waited for, a lost answer, a create that failed after its sandbox ran. Each
 * is deleted and charged like any browser (./usage.ts): one Kortix never
 * recorded gets a run from its sandbox's start to now.
 * TODO(platinum #4104): a failed create whose sandbox Platinum already deleted
 * is not found here; `usage.final` on the deleted browser would let Kortix
 * charge its seconds too.
 */
async function deleteStrayBrowsers(row: AccountRow, keep: string | null): Promise<void> {
  const rows = await platinum.listBrowsers({ kortix_browser_account: row.browserAccountId, 'kortix.managed': await sandboxOwnershipMarker() });
  for (const browser of rows) {
    if (browser.id === keep || browser.status === 'deleted') continue;
    await recordStrayRun(row, browser);
    const usage = await platinum.getBrowser(browser.id).then((b) => b?.usage ?? null).catch(() => null);
    await platinum.deleteBrowser(browser.id);
    logger.info('[browser-account] stray browser deleted', { browserId: browser.id, browserAccountId: row.browserAccountId });
    await closeRun(browser.id, 'stray', usage);
  }
}

/** A run for a browser Kortix did not record, with its compute window open from its sandbox's start (and stopped at its pause). */
async function recordStrayRun(row: AccountRow, browser: platinum.PlatinumBrowser): Promise<void> {
  const [known] = await db
    .select({ runId: browserAccountRuns.runId })
    .from(browserAccountRuns)
    .where(eq(browserAccountRuns.platinumBrowserId, browser.id))
    .limit(1);
  if (known) return;
  const times = browser.sandbox_id ? await platinum.getSandboxTimes(browser.sandbox_id) : null;
  // A sandbox that never started, or a browser never handed out (a create that failed), is not billed by Platinum.
  const from = platinum.billedFrom(browser, times?.startedAt ?? null);
  if (!times?.startedAt || !from) return;
  const metadata = (browser as { metadata?: Record<string, unknown> }).metadata ?? {};
  const purpose: LeaseKind = metadata.kortix_purpose === 'connect' ? 'connect' : 'agent';
  const sessionId = typeof metadata.kortix_session === 'string' && metadata.kortix_session ? metadata.kortix_session : null;
  const { run, created } = await recordBrowserRun({
    browserAccountId: row.browserAccountId,
    accountId: row.accountId,
    projectId: row.projectId,
    sessionId,
    userId: null,
    purpose,
    platinumBrowserId: browser.id,
    platinumSandboxId: browser.sandbox_id ?? null,
    openedAt: from,
  });
  // A create that answered meanwhile recorded it first: that run carries its charge.
  if (!created) return;
  await meterBrowserOpened(run, row.connectionId, from);
  if (times.stoppedAt && times.stoppedAt > times.startedAt && (times.state === 'stopped' || times.state === 'archived')) {
    await meterBrowserPaused(run.runId, times.stoppedAt);
  } else {
    // Platinum lists it as running: the window bills up to now (the liveness clamp needs the evidence).
    await meterBrowserAlive(run.runId);
  }
}

/** What the sweep read of an account's browser and lease: the values a compare-and-set holds the row to. */
function browserStateMatches(a: AccountRow, b: AccountRow): boolean {
  return (
    a.platinumBrowserId === b.platinumBrowserId &&
    a.pendingBrowserKey === b.pendingBrowserKey &&
    a.leaseHolder === b.leaseHolder &&
    a.leaseKind === b.leaseKind &&
    (a.leaseExpiresAt?.getTime() ?? null) === (b.leaseExpiresAt?.getTime() ?? null)
  );
}

/**
 * Clear the account's browser and lease columns, only while they still hold the
 * values `row` read: a lease renewed, or a browser bound, since then is not
 * cleared. Answers the row as it is after.
 */
async function clearBrowserColumns(row: AccountRow): Promise<AccountRow> {
  const [cleared] = await db
    .update(browserAccounts)
    .set({ platinumBrowserId: null, pendingBrowserKey: null, leaseKind: null, leaseHolder: null, leaseExpiresAt: null, updatedAt: new Date() })
    .where(
      and(
        eq(browserAccounts.browserAccountId, row.browserAccountId),
        sameValue(browserAccounts.platinumBrowserId, row.platinumBrowserId),
        sameValue(browserAccounts.pendingBrowserKey, row.pendingBrowserKey),
        sameValue(browserAccounts.leaseHolder, row.leaseHolder),
        sameValue(browserAccounts.leaseKind, row.leaseKind),
        row.leaseExpiresAt ? eq(browserAccounts.leaseExpiresAt, row.leaseExpiresAt) : isNull(browserAccounts.leaseExpiresAt),
      ),
    )
    .returning();
  if (cleared) return cleared;
  const [now] = await db.select().from(browserAccounts).where(eq(browserAccounts.browserAccountId, row.browserAccountId)).limit(1);
  return now ?? row;
}

/**
 * Delete the account's open browser (if any), close its run and compute
 * window, and clear the lease. Reads Platinum's usage first, for the account's
 * proxy total. Each step tolerates "already gone".
 * `ifUnchanged` (the sweep's, which acts on rows it read a moment ago): do
 * nothing when the account's browser or lease changed since `row` was read, and
 * clear the columns only while they still hold what `row` read.
 * TODO(platinum ask: final usage at delete): the read before delete misses the last minute.
 */
async function closeBrowser(row: AccountRow, reason: string, ifUnchanged = false): Promise<AccountRow> {
  if (ifUnchanged) {
    const [now] = await db.select().from(browserAccounts).where(eq(browserAccounts.browserAccountId, row.browserAccountId)).limit(1);
    if (now && !browserStateMatches(row, now)) return now;
  }
  if (row.platinumBrowserId) await retireBrowserRun(row.platinumBrowserId, reason);
  // A create Platinum was still starting: find it by its tags and delete it too.
  if (row.pendingBrowserKey) await deleteStrayBrowsers(row, null);
  return ifUnchanged
    ? clearBrowserColumns(row)
    : updateAccount(row.browserAccountId, { platinumBrowserId: null, pendingBrowserKey: null, leaseKind: null, leaseHolder: null, leaseExpiresAt: null });
}

async function retireBrowserRun(browserId: string, reason: string): Promise<void> {
  const usage = await platinum.getBrowser(browserId).then((b) => b?.usage ?? null).catch(() => null);
  await platinum.deleteBrowser(browserId);
  await closeRun(browserId, reason, usage);
}

/** Close the open run of `browserId` and its compute window. */
export async function closeRun(browserId: string, reason: string, usage: platinum.BrowserUsage | null): Promise<void> {
  const [run] = await db
    .update(browserAccountRuns)
    .set({
      closedAt: new Date(),
      closeReason: reason.slice(0, 32),
      ...(usage && Number.isFinite(usage.residential_bytes) ? { proxyBytes: Math.max(0, Math.round(usage.residential_bytes)) } : {}),
    })
    .where(and(eq(browserAccountRuns.platinumBrowserId, browserId), isNull(browserAccountRuns.closedAt)))
    .returning({ runId: browserAccountRuns.runId });
  if (run) await meterBrowserClosed(run.runId);
}

/** The open run of a browser, for liveness stamps. */
async function openRunId(browserId: string): Promise<string | null> {
  return (await openRun(browserId))?.runId ?? null;
}

/** The open run of a browser, whole: the sweep reopens its compute window after an idle pause. */
async function openRun(browserId: string): Promise<typeof browserAccountRuns.$inferSelect | null> {
  const [run] = await db
    .select()
    .from(browserAccountRuns)
    .where(and(eq(browserAccountRuns.platinumBrowserId, browserId), isNull(browserAccountRuns.closedAt)))
    .limit(1);
  return run ?? null;
}

// ─── a person adds, signs in, removes ──────────────────────────────────────

export interface CreateBrowserAccountInput {
  projectId: string;
  accountId: string;
  userId: string;
  owner: 'me' | 'workspace';
  label?: string;
  /** The sign-in page. Absent (or blank): a blank profile with no site, connected at once (no sign-in). */
  siteUrl?: unknown;
  country?: unknown;
  /** Browser settings (./settings.ts); unnamed fields take the defaults. `country` above wins over `settings.country`. */
  settings?: unknown;
  /** Whether the Kortix account's EU data boundary is on. */
  euBoundary: boolean;
}

/** The org's region keys, read only when a request names a region. */
async function regionKeysFor(raw: unknown): Promise<string[] | null> {
  const named = raw && typeof raw === 'object' && typeof (raw as { region?: unknown }).region === 'string' && (raw as { region: string }).region.trim();
  if (!named) return [];
  return (await platinum.listRegions())?.map((r) => r.region) ?? null;
}

/** A refused setting: `403 data_boundary` when the EU boundary refused it, else `400` naming the field. */
function settingsError(refusal: { field: string; error: string; boundary?: true }): BrowserAccountError {
  return refusal.boundary
    ? new BrowserAccountError(403, 'data_boundary', refusal.error, { feature: 'browser_accounts', field: refusal.field })
    : new BrowserAccountError(400, 'browser_account_settings_invalid', refusal.error, { field: refusal.field });
}

/** A new Browser account, and the live view its person signs in through. */
export async function createBrowserAccount(input: CreateBrowserAccountInput): Promise<{ account: BrowserAccountView; connect: ConnectLink }> {
  requireBrowsers();
  const blank = input.siteUrl === undefined || input.siteUrl === null || (typeof input.siteUrl === 'string' && !input.siteUrl.trim());
  const parsedSite = blank ? null : parseSiteUrl(input.siteUrl);
  if (parsedSite && !parsedSite.ok) throw new BrowserAccountError(400, 'browser_account_site_invalid', parsedSite.error);
  const site = parsedSite && parsedSite.ok ? parsedSite : { origin: BLANK_SITE, startUrl: BLANK_SITE, host: 'Blank profile' };
  const rawSettings = {
    ...(input.settings && typeof input.settings === 'object' && !Array.isArray(input.settings) ? (input.settings as Record<string, unknown>) : {}),
    ...(input.country !== undefined && input.country !== null && input.country !== '' ? { country: input.country } : {}),
  };
  const parsed = parseBrowserSettings(rawSettings, {
    current: { ...DEFAULT_BROWSER_SETTINGS, ...(input.euBoundary ? { country: 'DE' as const } : {}) },
    regions: await regionKeysFor(rawSettings),
    euBoundary: input.euBoundary,
  });
  if (!parsed.ok) throw settingsError(parsed);
  const label = (typeof input.label === 'string' && input.label.trim() ? input.label.trim() : defaultAccountLabel(site.host)).slice(0, 255);
  const connector = await ensureBrowserConnector(input.projectId, input.accountId);
  const connection = await createConnectionRow({
    accountId: input.accountId,
    projectId: input.projectId,
    connectorId: connector.connectorId,
    ownerType: input.owner === 'me' ? 'member' : 'project',
    ownerId: input.owner === 'me' ? input.userId : null,
    label,
    createdBy: input.userId,
  });
  // An account brought back under its old name starts a new identity: whatever the removed one still holds
  // in Platinum (its browser, strays and sealed profile) goes the way the sweep deletes a removed account's.
  const [previous] = await db.select().from(browserAccounts).where(eq(browserAccounts.connectionId, connection.connectionId)).limit(1);
  if (previous) {
    try {
      await destroyPlatinumSide(previous, 'account_replaced');
    } catch (error) {
      logPlatformFailure('removing the previous account’s profile failed', error);
      throw asAccountError(error);
    }
  }
  const [row] = await db
    .insert(browserAccounts)
    .values({
      connectionId: connection.connectionId,
      accountId: input.accountId,
      projectId: input.projectId,
      connectorId: connector.connectorId,
      siteOrigin: site.origin,
      startUrl: site.startUrl,
      ...settingsToStored(parsed.settings),
      proxyCredentialsEnc: parsed.customProxy ? sealProxyCredentials(input.projectId, parsed.customProxy) : null,
      createdBy: input.userId,
    })
    .onConflictDoUpdate({
      // A removed account brought back under its old name starts a new identity.
      target: browserAccounts.connectionId,
      set: {
        siteOrigin: site.origin,
        startUrl: site.startUrl,
        ...settingsToStored(parsed.settings),
        proxyCredentialsEnc: parsed.customProxy ? sealProxyCredentials(input.projectId, parsed.customProxy) : null,
        state: 'connecting',
        stateReason: null,
        // Nothing of the removed identity survives: its profile was deleted above, so the next sign-in seals a new one.
        platinumProfileId: null,
        platinumBrowserId: null,
        pendingBrowserKey: null,
        leaseKind: null,
        leaseHolder: null,
        leaseExpiresAt: null,
        lastSavedAt: null,
        lastUsedAt: null,
        updatedAt: new Date(),
      },
    })
    .returning();
  // Calls resolve only an account that holds its credential. A first sign-in not finished yet has one too:
  // `state` says it is connecting, so an agent's status call reads that and open names the person's sign-in page.
  await ensureKortixAgentAccount({ projectId: input.projectId, connectorId: connector.connectorId, connectionId: connection.connectionId, service: 'browser' });
  if (blank) {
    // No site, no sign-in: the profile exists and the account reads as signed in, so an agent opens it at once.
    try {
      const withProfile = await ensureProfile(row!);
      const ready = await updateAccount(withProfile.browserAccountId, { state: 'connected', stateReason: null });
      return { account: view(ready, connection, `user:${input.userId}`, NO_USAGE), connect: { status: 'not_needed' } };
    } catch (error) {
      await deleteBrowserAccount({ projectId: input.projectId, connectionId: connection.connectionId, platinumBestEffort: true }).catch(() => {});
      throw asAccountError(error);
    }
  }
  let connect: ConnectLink;
  try {
    connect = await startConnect({ projectId: input.projectId, connectionId: connection.connectionId, userId: input.userId });
  } catch (error) {
    // No sign-in window, no account: a person never sees an account they could not sign in to.
    await deleteBrowserAccount({ projectId: input.projectId, connectionId: connection.connectionId, platinumBestEffort: true }).catch(() => {});
    throw error;
  }
  const [fresh] = await db.select().from(browserAccounts).where(eq(browserAccounts.browserAccountId, row!.browserAccountId)).limit(1);
  return { account: view(fresh ?? row!, connection, `user:${input.userId}`, NO_USAGE), connect };
}

async function createConnectionRow(input: {
  accountId: string;
  projectId: string;
  connectorId: string;
  ownerType: 'member' | 'project';
  ownerId: string | null;
  label: string;
  createdBy: string;
}): Promise<ConnectionRow> {
  return db.transaction(async (tx) => {
    const sameOwner = and(
      eq(connectorConnections.connectorId, input.connectorId),
      eq(connectorConnections.ownerType, input.ownerType),
      input.ownerId === null ? isNull(connectorConnections.ownerId) : eq(connectorConnections.ownerId, input.ownerId),
    );
    const rows = await tx.select().from(connectorConnections).where(sameOwner).for('update');
    const existing = rows.find((r) => r.label.toLowerCase() === input.label.toLowerCase());
    if (existing && existing.status !== 'revoked') {
      throw new BrowserAccountError(409, 'browser_account_label_taken', `An account named “${input.label}” already exists. Pick another name.`);
    }
    const hasDefault = rows.some((r) => r.isDefault && r.status === 'active');
    if (existing) {
      // A person adds the same name again: bring the removed account back.
      const back = await connectConnection(existing.connectionId, { ...(hasDefault ? {} : { isDefault: true }) }, tx, 'reconnect');
      if (!back) throw new BrowserAccountError(409, 'browser_account_label_taken', `The name “${input.label}” is in use. Pick another name.`);
      return back;
    }
    try {
      const [created] = await tx
        .insert(connectorConnections)
        .values({
          accountId: input.accountId,
          projectId: input.projectId,
          connectorId: input.connectorId,
          ownerType: input.ownerType,
          ownerId: input.ownerId,
          label: input.label,
          status: 'active',
          isDefault: !hasDefault,
          createdBy: input.createdBy,
        })
        .returning();
      return created!;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new BrowserAccountError(409, 'browser_account_label_taken', `The name “${input.label}” is in use. Pick another name.`);
      }
      throw error;
    }
  });
}

/**
 * Take the lease for `holder` with one conditional UPDATE: it lands only when
 * the lease is free, expired, or already this holder's of the same kind.
 */
async function takeLease(row: AccountRow, holder: string, kind: LeaseKind, minutes: number): Promise<AccountRow | null> {
  const now = new Date();
  const [taken] = await db
    .update(browserAccounts)
    .set({ leaseKind: kind, leaseHolder: holder, leaseExpiresAt: new Date(now.getTime() + minutes * 60_000), updatedAt: now })
    .where(
      and(
        eq(browserAccounts.browserAccountId, row.browserAccountId),
        or(
          isNull(browserAccounts.leaseExpiresAt),
          lt(browserAccounts.leaseExpiresAt, now),
          and(eq(browserAccounts.leaseHolder, holder), eq(browserAccounts.leaseKind, kind)),
        ),
      ),
    )
    .returning();
  return taken ?? null;
}

function busyError(heldBy: LeaseKind, until: Date): BrowserAccountError {
  return heldBy === 'connect'
    ? new BrowserAccountError(409, 'browser_account_busy', 'A person is signing this account in right now. Try again in a few minutes.', {
        held_by: 'connect',
        held_until: until.toISOString(),
      })
    : new BrowserAccountError(
        409,
        'browser_account_busy',
        `Another session is using this account until ${until.toISOString()}. One browser runs per account at a time: try again after that, or use another account.`,
        { held_by: 'agent', held_until: until.toISOString() },
      );
}

/**
 * Take the lease, or answer why not. A lease taken over after it ran out first
 * retires the previous holder's browser (an agent's is saved into the profile),
 * so no browser outlives its lease unrecorded.
 */
async function leaseOrBusy(projectId: string, connectionId: string, loaded: AccountRow, holder: string, kind: LeaseKind, minutes: number): Promise<AccountRow> {
  const decision = decideLease(loaded, holder, kind, new Date());
  if (decision.kind === 'busy') throw busyError(decision.heldBy, decision.until);
  const leased = await takeLease(loaded, holder, kind, minutes);
  if (leased && decision.kind === 'free') {
    // Retire only what the ended lease left behind (it was on the row before this call); a browser
    // or create that appeared since is a concurrent call of this same holder's, and it is kept.
    const leftBrowser = !!loaded.platinumBrowserId && loaded.platinumBrowserId === leased.platinumBrowserId;
    const leftCreate = !!loaded.pendingBrowserKey && loaded.pendingBrowserKey === leased.pendingBrowserKey;
    if (leftBrowser || leftCreate) return retireStaleBrowser(leased, loaded.leaseKind);
  }
  if (leased) return leased;
  const again = decideLease((await loadAccount(projectId, connectionId)).row, holder, kind, new Date());
  throw again.kind === 'busy' ? busyError(again.heldBy, again.until) : new BrowserAccountError(409, 'browser_account_busy', 'The account changed hands. Try again.');
}

async function retireStaleBrowser(row: AccountRow, previousKind: LeaseKind | null): Promise<AccountRow> {
  if (row.platinumBrowserId) {
    if (previousKind === 'agent' && row.platinumProfileId) await platinum.saveProfile(row.platinumBrowserId, row.platinumProfileId).catch(() => null);
    await retireBrowserRun(row.platinumBrowserId, 'lease_ended');
  }
  if (row.pendingBrowserKey) await deleteStrayBrowsers(row, null);
  return updateAccount(row.browserAccountId, { platinumBrowserId: null, pendingBrowserKey: null });
}

async function ensureProfile(row: AccountRow): Promise<AccountRow> {
  if (row.platinumProfileId) return row;
  const profile = await platinum.createProfile({ name: `kortix-${row.browserAccountId}`, metadata: platinumMetadata(row) });
  return updateAccount(row.browserAccountId, { platinumProfileId: profile.id });
}

/**
 * Open (or reopen) the account's sign-in browser for a person: the same
 * profile, machine and network exit the agents use, on the sign-in page,
 * behind a `control` live link only this person gets. Answers `starting` while
 * Platinum starts the browser; calling it again picks the same browser up.
 */
export async function startConnect(input: { projectId: string; connectionId: string; userId: string }): Promise<ConnectLink> {
  requireBrowsers();
  const { row: loaded } = await loadAccount(input.projectId, input.connectionId);
  const holder = `user:${input.userId}`;
  const decision = decideLease(loaded, holder, 'connect', new Date());
  if (decision.kind === 'mine' && decision.browserId) {
    // The sign-in page first (a browser Platinum restarted comes back on a blank tab): a control link has no address bar.
    const startUrl = loaded.startUrl;
    // A sign-in browser its idle timeout paused is resumed: that runs it again, so every resume passes the admission.
    const status = (await platinum.getBrowser(decision.browserId).catch(() => null))?.status ?? null;
    const onPage = await platinum
      .mintCdpUrlForUse(decision.browserId, 120, { status, admit: () => requireFunded(loaded.accountId) })
      .then((cdp) => platinum.openPage(cdp.cdp_url, startUrl, OPEN_PAGE_WAIT_MS, { onlyIfBlank: true }))
      .then(() => true)
      .catch((error) => {
        logPlatformFailure('sign-in page not open yet', error);
        return false;
      });
    if (!onPage && !(await signInPageWaitedOut(decision.browserId))) return { status: 'starting', retry_after_ms: 3_000 };
    const link = await platinum.mintControlLink(decision.browserId, CONNECT_LEASE_MINUTES * 60).catch((error) => {
      if (platinum.notReadyYet(error)) return null;
      throw asAccountError(error);
    });
    if (!link) return { status: 'starting', retry_after_ms: 5_000 };
    return { status: 'ready', live_url: link.url, expires_at: link.expires_at };
  }
  // This person's sign-in browser is still starting: ask for it again, without taking a new lease.
  const continuing = decision.kind === 'mine' && !!loaded.pendingBrowserKey;
  if (!continuing) await requireFunded(loaded.accountId);
  let row = continuing ? loaded : await leaseOrBusy(input.projectId, input.connectionId, loaded, holder, 'connect', CONNECT_LEASE_MINUTES);
  try {
    row = await ensureProfile(row);
    const opened = await ensureBrowser(row, input.connectionId, 'connect', { sessionId: null, userId: input.userId }, CONNECT_WAIT_MS);
    if ('notYet' in opened) {
      return { status: 'starting', retry_after_ms: opened.retryAfterMs, ...(opened.notYet === 'preparing_region' ? { preparing_region: true } : {}) };
    }
    row = opened.row;
    // A control link has no address bar: the person gets the view once the sign-in page is open
    // (the next call retries it, the `mine` branch above).
    const browserId = opened.browser.id;
    const startUrl = row.startUrl;
    const onPage = await (opened.browser.cdp_url ? Promise.resolve(opened.browser.cdp_url) : platinum.mintCdpUrl(browserId, 120).then((c) => c.cdp_url))
      .then((cdpUrl) => platinum.openPage(cdpUrl, startUrl, OPEN_PAGE_WAIT_MS))
      .then(() => true)
      .catch((error) => {
        logPlatformFailure('sign-in page not open yet', error);
        return false;
      });
    if (!onPage) return { status: 'starting', retry_after_ms: 3_000 };
    // The browser exists from here on: a link Platinum cannot mint yet is retried
    // by the next call (the `mine` branch above), never a reason to tear it down.
    const link = await platinum.mintControlLink(opened.browser.id, CONNECT_LEASE_MINUTES * 60).catch((error) => {
      logPlatformFailure('live link not minted yet', error);
      return null;
    });
    if (!link) return { status: 'starting', retry_after_ms: 3_000 };
    return { status: 'ready', live_url: link.url, expires_at: link.expires_at };
  } catch (error) {
    logPlatformFailure('sign-in browser failed', error);
    if (!leaseMovedOn(error)) await closeBrowser((await loadAccount(input.projectId, input.connectionId)).row, 'connect_failed').catch(() => {});
    throw asAccountError(error);
  }
}

/** How long a sign-in browser may fail to open its page before the person gets the view anyway. */
const SIGN_IN_PAGE_PATIENCE_MS = 90_000;

/** The sign-in browser has run long enough that a page that will not open should not hold the person back. */
async function signInPageWaitedOut(browserId: string): Promise<boolean> {
  const run = await openRun(browserId);
  return !run || Date.now() - run.openedAt.getTime() > SIGN_IN_PAGE_PATIENCE_MS;
}

/** A Platinum failure in the log: its status and code, never a URL or a token. */
function logPlatformFailure(what: string, error: unknown): void {
  logger.warn(`[browser-connector] ${what}`, {
    status: error instanceof platinum.BrowserPlatformError ? error.status : null,
    code: error instanceof platinum.BrowserPlatformError ? error.code : null,
    error: error instanceof Error ? error.message.slice(0, 300) : String(error),
  });
}

/** The person pressed Done: save the browser into the profile, close it, mark the account connected. */
export async function completeConnect(input: { projectId: string; connectionId: string; userId: string }): Promise<{
  account: BrowserAccountView;
  saved: platinum.SavedProfile;
}> {
  const { row, connection } = await loadAccount(input.projectId, input.connectionId);
  const holder = `user:${input.userId}`;
  if (row.leaseKind !== 'connect' || row.leaseHolder !== holder || !row.platinumBrowserId || !row.platinumProfileId) {
    throw new BrowserAccountError(409, 'browser_account_no_sign_in', 'No sign-in is open for this account. Press Connect to start one.');
  }
  let saved: platinum.SavedProfile;
  try {
    saved = await platinum.saveProfile(row.platinumBrowserId, row.platinumProfileId);
  } catch (error) {
    throw asAccountError(error);
  }
  if (saved.cookie_count === 0) {
    throw new BrowserAccountError(422, 'browser_account_not_signed_in', 'The browser holds no sign-in yet. Sign in to the site in the window, then press Done.');
  }
  await closeBrowser(row, 'connected');
  const updated = await updateAccount(row.browserAccountId, { state: 'connected', stateReason: null, lastSavedAt: new Date() });
  // The account reads as signed in wherever connector accounts are listed.
  await ensureKortixAgentAccount({ projectId: row.projectId, connectorId: row.connectorId, connectionId: connection.connectionId, service: 'browser' });
  // The session whose agent added the account waits for this sign-in: resume it, once, as Done on request_human does.
  // Best effort, like the notice itself: the sign-in is saved either way.
  const waiting = await takeSigninSession(connection.connectionId).catch((error) => {
    logger.warn('[browser-connector] could not read the session waiting for this sign-in', { connection_id: connection.connectionId, error: String(error).slice(0, 300) });
    return null;
  });
  // Only a private session of this workspace that works for the person who pressed Done: a stale or foreign key resumes nothing.
  const resumes =
    waiting !== null &&
    (await resolveSessionPersonalOwner({ projectId: row.projectId, sessionId: waiting, legacyUserId: null, strict: true }).catch(() => null)) === input.userId;
  if (waiting && resumes) {
    await notifyBrowserRequestEnded({
      sessionId: waiting,
      handoffId: `signin-${connection.connectionId}-${updated.lastSavedAt?.getTime() ?? Date.now()}`,
      reason: connection.label,
      outcome: 'signed_in',
      actorUserId: input.userId,
    });
  }
  return { account: await viewOne(updated, connection, holder), saved };
}

/** The person closed the sign-in window. A first sign-in that never finished removes the account. */
export async function cancelConnect(input: { projectId: string; connectionId: string; userId: string }): Promise<{ account: BrowserAccountView | null }> {
  const { row, connection } = await loadAccount(input.projectId, input.connectionId);
  const holder = `user:${input.userId}`;
  let current = row;
  if (row.leaseKind === 'connect' && row.leaseHolder === holder) current = await closeBrowser(row, 'cancelled');
  if (current.state === 'connecting' && !current.lastSavedAt) {
    await deleteBrowserAccount({ projectId: input.projectId, connectionId: input.connectionId });
    return { account: null };
  }
  return { account: await viewOne(current, connection, holder) };
}

export interface UpdateSettingsResult {
  account: BrowserAccountView;
  /** Settings that give the site another machine or network address; non-empty on an account with a saved sign-in. */
  identity_changed: Array<'country' | 'os' | 'proxy'>;
  /** Settings apply when the account's next browser opens; an open browser keeps its own. */
  applies: 'next_open';
}

/**
 * Change an account's browser settings. They apply at the next open: an open
 * browser keeps the settings it was created with. A change of country, OS or
 * proxy on an account with a saved sign-in is reported (`identity_changed`):
 * the site sees another network address or machine and may ask to sign in again.
 */
export async function updateBrowserAccountSettings(input: {
  projectId: string;
  connectionId: string;
  userId: string;
  settings: unknown;
  euBoundary: boolean;
}): Promise<UpdateSettingsResult> {
  const loaded = await loadAccount(input.projectId, input.connectionId);
  // A row that still names its old project secret is moved first, so that secret is never orphaned by this write.
  const row = await migrateLegacyProxyRow(loaded.row);
  const connection = loaded.connection;
  const before = accountSettings(row);
  const parsed = parseBrowserSettings(input.settings, { current: before, regions: await regionKeysFor(input.settings), euBoundary: input.euBoundary });
  if (!parsed.ok) throw settingsError(parsed);
  const next = parsed.settings;
  // The route that calls this checks the manage gate; the credentials are sealed onto this row and nowhere else.
  const updated = await updateAccount(row.browserAccountId, {
    ...settingsToStored(next),
    ...(parsed.customProxy ? { proxyCredentialsEnc: sealProxyCredentials(row.projectId, parsed.customProxy) } : {}),
    // Leaving the custom proxy removes its credentials.
    ...(next.proxy !== 'custom' ? { proxyCredentialsEnc: null } : {}),
  });
  const changed = identityChanges(before, next);
  return {
    account: await viewOne(updated, connection, `user:${input.userId}`),
    identity_changed: row.lastSavedAt ? changed : [],
    applies: 'next_open',
  };
}

/** Disconnect: delete the open browser and the Platinum profile, then the account. */
export async function deleteBrowserAccount(input: {
  projectId: string;
  connectionId: string;
  /**
   * The rollback of an add that never opened a browser: the Kortix rows go even when
   * Platinum does not answer. A person never keeps an account they could not sign in
   * to; anything Platinum still holds is the sweep's to delete.
   */
  platinumBestEffort?: boolean;
}): Promise<void> {
  const { row } = await loadAccount(input.projectId, input.connectionId);
  try {
    await destroyPlatinumSide(row, input.platinumBestEffort ? 'add_failed' : 'deleted');
  } catch (error) {
    if (!input.platinumBestEffort) throw error;
    logPlatformFailure('cleaning up a failed add in Platinum failed; the account is removed anyway', error);
  }
  await db.delete(browserAccounts).where(eq(browserAccounts.browserAccountId, row.browserAccountId));
  await revokeConnections(eq(connectorConnections.connectionId, input.connectionId), {
    set: { isDefault: false },
    metadata: { revokedReason: 'browser_account_removed' },
  });
}

/** Delete everything the account holds in Platinum. Each step tolerates "already gone". */
export async function destroyPlatinumSide(row: AccountRow, reason: string): Promise<void> {
  if (row.platinumBrowserId) await retireBrowserRun(row.platinumBrowserId, reason);
  await deleteStrayBrowsers(row, null);
  if (row.platinumProfileId) await platinum.deleteProfile(row.platinumProfileId);
  // The account's old project secret, if its credentials were never moved onto the row.
  await migrateLegacyProxyRow(row);
}

export interface BrowserAccountOwner {
  connectionId: string;
  ownerType: ConnectionRow['ownerType'];
  ownerId: string | null;
}

/** Every live account of the workspace's Browser connector, with its owner. */
export async function browserAccountOwners(projectId: string): Promise<BrowserAccountOwner[]> {
  const rows = await db
    .select({
      connectionId: connectorConnections.connectionId,
      ownerType: connectorConnections.ownerType,
      ownerId: connectorConnections.ownerId,
      providerType: connectors.providerType,
      config: connectors.config,
    })
    .from(connectorConnections)
    .innerJoin(connectors, eq(connectors.connectorId, connectorConnections.connectorId))
    .where(and(eq(connectorConnections.projectId, projectId), sql`${connectorConnections.status} <> 'revoked'`));
  return rows
    .filter((r) => r.providerType === 'mcp' && kortixAgentServiceForUrl(String((r.config as { url?: unknown } | null)?.url ?? '')) === 'browser')
    .map(({ connectionId, ownerType, ownerId }) => ({ connectionId, ownerType, ownerId }));
}

/** The Browser accounts of a workspace a person may see (`connectionIds` from {@link browserAccountOwners}, filtered by the route). */
export async function listBrowserAccounts(projectId: string, connectionIds: readonly string[], viewerUserId: string | null): Promise<BrowserAccountView[]> {
  if (connectionIds.length === 0) return [];
  const rows = await db
    .select({ row: browserAccounts, connection: connectorConnections })
    .from(browserAccounts)
    .innerJoin(connectorConnections, eq(connectorConnections.connectionId, browserAccounts.connectionId))
    .where(
      and(
        eq(browserAccounts.projectId, projectId),
        inArray(browserAccounts.connectionId, [...connectionIds]),
        sql`${connectorConnections.status} <> 'revoked'`,
      ),
    );
  const usage = await usageForAccounts(rows.map((r) => r.row.browserAccountId));
  const holder = viewerUserId ? `user:${viewerUserId}` : null;
  return rows
    .map(({ row, connection }) => view(row, connection, holder, usage.get(row.browserAccountId) ?? NO_USAGE))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export async function getBrowserAccountView(projectId: string, connectionId: string, viewerUserId: string | null): Promise<BrowserAccountView> {
  const { row, connection } = await loadAccount(projectId, connectionId);
  return viewOne(row, connection, viewerUserId ? `user:${viewerUserId}` : null);
}

// ─── an agent uses it ──────────────────────────────────────────────────────

/** The settings an agent may choose when it adds an account. A custom proxy and its sign-in stay a person's to enter. */
const AGENT_CREATE_SETTINGS = ['display', 'os', 'proxy', 'idle_minutes', 'max_minutes'] as const;

/** The connection's metadata key that names the session waiting for the account's first sign-in. */
const SIGNIN_SESSION_KEY = 'browser_signin_session';

/** Remember the session that added the account, so Done on the sign-in resumes it. */
async function recordSigninSession(connectionId: string, sessionId: string): Promise<void> {
  await db
    .update(connectorConnections)
    .set({ metadata: sql`coalesce(${connectorConnections.metadata}, '{}'::jsonb) || jsonb_build_object(${SIGNIN_SESSION_KEY}::text, ${sessionId}::text)` })
    .where(eq(connectorConnections.connectionId, connectionId));
}

/** Clear the waiting session and answer it, or null when there is none (or another Done took it first: one UPDATE). */
async function takeSigninSession(connectionId: string): Promise<string | null> {
  const rows = (await db.execute(sql`
    update kortix.connector_connections c
       set metadata = c.metadata - ${SIGNIN_SESSION_KEY}::text
      from (select connection_id, metadata->>${SIGNIN_SESSION_KEY}::text as session_id
              from kortix.connector_connections
             where connection_id = ${connectionId}
               for update) old
     where c.connection_id = old.connection_id and old.session_id is not null
    returning old.session_id as session_id`)) as unknown as Array<{ session_id: string | null }>;
  return rows[0]?.session_id ?? null;
}

/**
 * `create_account`: an agent adds an account for the person its session works for, through
 * {@link createBrowserAccount}, the Add account route's create. That person is the one whose own accounts
 * the session reaches (the on-behalf-of person of a private session, `resolveSessionPersonalOwner`), so the
 * agent can open the account it adds. The account is always theirs (owner "me"): an agent never widens who
 * reaches an account. A site that needs a sign-in answers `person_url`, never the live view.
 */
export async function createForCaller(input: { projectId: string; caller: BrowserCaller; args: Record<string, unknown> }): Promise<Record<string, unknown>> {
  const { projectId, caller, args } = input;
  if (caller.actingAs) throw new BrowserAccountError(403, 'impersonation_forbidden', 'Browser accounts cannot be changed while acting as a customer.');
  const person = await resolveSessionPersonalOwner({ projectId, sessionId: caller.sessionId, legacyUserId: null, strict: true });
  if (!person) {
    throw new BrowserAccountError(
      403,
      'browser_account_no_person',
      'Only a private session working for its person can add a Browser account (this one is shared, unattended, or was prompted by someone else). Use an account shared with you, or ask the person to run this from their own chat.',
    );
  }
  if (args.proxy === 'custom') {
    throw new BrowserAccountError(400, 'browser_account_settings_invalid', 'proxy is "managed" or "none". A custom proxy is set by a person in the account’s settings.', { field: 'proxy' });
  }
  const accountId = await accountKeyOfWorkspace(projectId);
  if (!accountId) throw new BrowserAccountError(404, 'browser_account_not_found', 'No such workspace.');
  const { account, connect } = await createBrowserAccount({
    projectId,
    accountId,
    userId: person,
    owner: 'me',
    label: typeof args.label === 'string' ? args.label : undefined,
    siteUrl: args.site_url,
    country: args.country,
    settings: Object.fromEntries(AGENT_CREATE_SETTINGS.filter((key) => args[key] !== undefined && args[key] !== null).map((key) => [key, args[key]])),
    euBoundary: (await accountDataBoundary(accountId)) === 'eu',
  });
  const base = { account: account.label, connection_id: account.connection_id, state: account.state };
  // Done on the sign-in resumes this session (completeConnect).
  if (connect.status !== 'not_needed' && caller.sessionId) await recordSigninSession(account.connection_id, caller.sessionId);
  if (connect.status === 'not_needed') {
    return { ...base, sign_in_needed: false, next: `A blank profile, signed in to nothing. Call open with --account "${account.label}" now.` };
  }
  return {
    ...base,
    sign_in_needed: true,
    person_url: personUrl(projectId, account.connection_id),
    next:
      `Post person_url in the chat: it opens the live browser on ${account.site.host}, where the person signs in (two-factor included) and presses Done. ` +
      `Then end your turn: say only what the person must do; never mention timers, waking or schedules (sign in there, press Done). Set no follow-up. After their Done, open it with --account "${account.label}". Never type a password for them.`,
  };
}

export interface OpenResult {
  account: string;
  site: string;
  state: AccountRow['state'];
  lease_expires_at: string;
  reused: boolean;
  cdp_url: string;
  cdp_url_expires_at: string;
}

function callerHolder(caller: BrowserCaller): string {
  const holder = holderFor(caller);
  if (!holder) throw new BrowserAccountError(403, 'browser_account_no_caller', 'Open a Browser account from a Kortix session.');
  return holder;
}

/** Open the account's browser for this caller (or hand back the one it holds, with a fresh CDP URL). */
export async function openForCaller(input: { projectId: string; connectionId: string; caller: BrowserCaller; minutes?: unknown }): Promise<OpenResult> {
  requireBrowsers();
  const { row: loaded, connection } = await loadAccount(input.projectId, input.connectionId);
  if (loaded.state === 'connecting' || !loaded.platinumProfileId) {
    throw new BrowserAccountError(
      409,
      'browser_account_not_connected',
      `Nobody has signed in to “${connection.label}” yet. Ask the person to connect it: ${personUrl(input.projectId, input.connectionId)}`,
    );
  }
  const holder = callerHolder(input.caller);
  const minutes = agentLeaseMinutes(input.minutes, accountSettings(loaded).max_minutes);
  const decision = decideLease(loaded, holder, 'agent', new Date());
  // A new browser needs a funded workspace; the holder's running browser (or its create still starting) does not.
  // One its idle timeout paused does: connecting to it resumes it, and its compute is charged again.
  const holdsBrowser = decision.kind === 'mine' && (loaded.platinumBrowserId || loaded.pendingBrowserKey);
  // One read of the held browser's status decides both the admission here and the resume at its hand-out.
  const heldStatus = loaded.platinumBrowserId ? ((await platinum.getBrowser(loaded.platinumBrowserId).catch(() => null))?.status ?? null) : null;
  if (!holdsBrowser || platinum.isPausedStatus(heldStatus)) await requireFunded(loaded.accountId);
  const leased = await leaseOrBusy(input.projectId, input.connectionId, loaded, holder, 'agent', minutes);
  const base = { account: connection.label, site: leased.siteOrigin, state: leased.state, lease_expires_at: leased.leaseExpiresAt!.toISOString() };
  const reuse = decision.kind === 'mine' && leased.platinumBrowserId ? leased.platinumBrowserId : null;
  try {
    if (reuse) {
      // An idle-paused browser is resumed first: after a filter generation change Platinum wakes it only on its own resume.
      // Every resume passes the billing admission on the read that triggers it.
      const cdp = await platinum.mintCdpUrlForUse(reuse, minutes * 60, { status: heldStatus, admit: () => requireFunded(loaded.accountId) }).catch((error) => {
        if (!platinum.notReadyYet(error)) throw error;
        throw new BrowserAccountError(409, 'browser_account_starting', 'The account’s browser is restarting. Call open again in 15 seconds: you get this same browser.', {
          retry_after_seconds: 15,
        });
      });
      await updateAccount(leased.browserAccountId, { lastUsedAt: new Date() });
      const runId = await openRunId(reuse);
      if (runId) await meterBrowserAlive(runId);
      return { ...base, reused: true, cdp_url: cdp.cdp_url, cdp_url_expires_at: cdp.expires_at };
    }
    const opened = await ensureBrowser(leased, input.connectionId, 'agent', input.caller, AGENT_WAIT_MS);
    if ('notYet' in opened) {
      throw new BrowserAccountError(
        409,
        'browser_account_starting',
        opened.notYet === 'preparing_region'
          ? 'The browser is being prepared in this region (its first use there, about a minute). Call open again in 15 seconds: you get this same browser.'
          : 'The account’s browser is still starting (a cold start can take a minute). Call open again in 15 seconds: you get this same browser.',
        { retry_after_seconds: 15 },
      );
    }
    const browser = opened.browser;
    // The create's own URL lasts an hour; a longer lease gets one that lasts it.
    const cdp =
      minutes > 60 || !browser.cdp_url
        ? await platinum.mintCdpUrl(browser.id, minutes * 60)
        : { cdp_url: browser.cdp_url, expires_at: browser.cdp_url_expires_at ?? '' };
    return { ...base, reused: false, cdp_url: cdp.cdp_url, cdp_url_expires_at: cdp.expires_at };
  } catch (error) {
    // A browser still starting keeps its lease and key; any other failure hands the lease back.
    if (!(error instanceof BrowserAccountError)) logPlatformFailure('agent browser failed', error);
    if (!reuse && !leaseMovedOn(error) && !(error instanceof BrowserAccountError && error.code === 'browser_account_starting')) {
      const current = (await loadAccount(input.projectId, input.connectionId)).row;
      await closeBrowser(current, 'open_failed').catch(() => {});
    }
    throw asAccountError(error);
  }
}

/** Save the browser into the account's profile and close it. */
export async function closeForCaller(input: { projectId: string; connectionId: string; caller: BrowserCaller; save?: boolean }): Promise<{
  closed: boolean;
  saved: { cookie_count: number } | null;
}> {
  const { row } = await loadAccount(input.projectId, input.connectionId);
  const holder = callerHolder(input.caller);
  const decision = decideLease(row, holder, 'agent', new Date());
  if (decision.kind === 'free') return { closed: false, saved: null };
  if (decision.kind === 'busy') throw new BrowserAccountError(409, 'browser_account_not_yours', 'This session did not open the account’s browser.');
  let saved: { cookie_count: number } | null = null;
  if (row.platinumBrowserId && row.platinumProfileId && input.save !== false) {
    saved = await platinum
      .saveProfile(row.platinumBrowserId, row.platinumProfileId)
      .then((s) => ({ cookie_count: s.cookie_count }))
      .catch((error) => {
        logger.warn('[browser-connector] save at close failed; the profile keeps its last save', { error: String(error) });
        return null;
      });
  }
  // A clean close for the session's agent-browser (CDP close 1008), so its next command launches again at once:
  // a browser deleted under an open connection left it waiting ~3 s first (dev, 2026-12-05).
  if (row.platinumBrowserId) await platinum.dropCdpClients(row.platinumBrowserId).catch(() => {});
  await closeBrowser(row, 'closed');
  if (saved) await updateAccount(row.browserAccountId, { lastSavedAt: new Date() });
  return { closed: true, saved };
}

/** What the agent needs to decide its next step. */
export async function statusForCaller(input: { projectId: string; connectionId: string; caller: BrowserCaller }): Promise<Record<string, unknown>> {
  const { row, connection } = await loadAccount(input.projectId, input.connectionId);
  const holder = holderFor(input.caller);
  const now = new Date();
  const live = !!row.leaseExpiresAt && row.leaseExpiresAt > now;
  const mine = live && holder !== null && row.leaseHolder === holder && row.leaseKind === 'agent';
  const settings = accountSettings(row);
  return {
    account: connection.label,
    site: row.siteOrigin,
    country: row.country,
    browser: {
      network: settings.proxy === 'managed' ? `residential (${settings.country})` : settings.proxy === 'custom' ? 'custom proxy' : 'direct',
      display: settings.display,
      os: settings.os,
      ...(settings.region ? { region: settings.region } : {}),
      max_minutes: settings.max_minutes,
      idle_minutes: settings.idle_minutes,
    },
    state: row.state,
    ...(row.stateReason ? { state_reason: row.stateReason } : {}),
    open: mine ? { by_you: true, lease_expires_at: row.leaseExpiresAt!.toISOString() } : live ? { by_you: false, until: row.leaseExpiresAt!.toISOString() } : null,
    last_saved_at: row.lastSavedAt?.toISOString() ?? null,
    person_url: personUrl(input.projectId, input.connectionId),
  };
}

/** The site showed its sign-in page: the account needs its person to connect it again. */
export async function reportSignedOut(input: { projectId: string; connectionId: string; caller: BrowserCaller; note?: unknown }): Promise<Record<string, unknown>> {
  const { row } = await loadAccount(input.projectId, input.connectionId);
  callerHolder(input.caller);
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 300) : '';
  await updateAccount(row.browserAccountId, { state: 'signed_out', stateReason: note || 'The site asked to sign in again.' });
  return {
    state: 'signed_out',
    person_url: personUrl(input.projectId, input.connectionId),
    next: 'Call close with save: false, then tell the person this account needs them to sign in again, with person_url.',
  };
}

// ─── errors ────────────────────────────────────────────────────────────────

/** A Platinum failure as a refusal the caller can read. */
export function asAccountError(error: unknown): Error {
  if (error instanceof BrowserAccountError) return error;
  if (error instanceof platinum.BrowserPlatformError) {
    if (error.code === 'residential_proxy_requires_payment' || error.code === 'residential_proxy_unavailable') {
      return new BrowserAccountError(402, 'browser_account_proxy_unavailable', 'The residential network is not available on this deployment’s Platinum plan.');
    }
    if (error.code === 'proxy_invalid' || error.code === 'proxy_auth_failed' || error.code === 'proxy_unreachable') {
      // The account's own proxy refused or did not answer: its settings need a person.
      return new BrowserAccountError(502, 'browser_account_proxy_failed', `The account’s custom proxy failed (${error.code}). Check its server and sign-in in the account’s settings.`);
    }
    if (error.status === 400 && error.code === 'bad_request') {
      // Platinum refused a setting Kortix accepted: say which, so a person can change it.
      return new BrowserAccountError(400, 'browser_account_settings_rejected', `The browser platform refused the account’s settings: ${error.message}`);
    }
    if (error.code === 'proxy_exit_unreachable') {
      // The account's residential session (one per profile and country) answers nothing.
      return new BrowserAccountError(502, 'browser_account_exit_unreachable', 'The account’s residential network address does not answer. Try again in a minute; if it keeps failing, reconnect the account.');
    }
    if (error.status === 429 || error.code === 'quota_exceeded' || error.code === 'pool_exceeded' || error.code === 'capacity') {
      return new BrowserAccountError(429, 'browser_account_capacity', 'No browser is free right now. Try again in a minute.');
    }
    return new BrowserAccountError(502, 'browser_account_platform_error', `The browser platform failed: ${error.message}`);
  }
  return error instanceof Error ? error : new Error(String(error));
}

// ─── the sweep's rows (./sweep.ts) ─────────────────────────────────────────

export async function sweepCandidates(limit = 50): Promise<{ expired: AccountRow[]; open: AccountRow[]; orphaned: AccountRow[] }> {
  const now = new Date();
  const expired = await db
    .select()
    .from(browserAccounts)
    .where(and(isNotNull(browserAccounts.leaseExpiresAt), lt(browserAccounts.leaseExpiresAt, now)))
    .limit(limit);
  const open = await db
    .select()
    .from(browserAccounts)
    .where(and(isNotNull(browserAccounts.platinumBrowserId), gte(browserAccounts.leaseExpiresAt, now)))
    .limit(limit);
  const orphaned = await db
    .select({ row: browserAccounts })
    .from(browserAccounts)
    .leftJoin(connectorConnections, eq(connectorConnections.connectionId, browserAccounts.connectionId))
    .where(or(isNull(browserAccounts.connectionId), eq(connectorConnections.status, 'revoked')))
    .limit(limit);
  return { expired, open, orphaned: orphaned.map((r) => r.row) };
}

/** The sweep's close: only while the account still holds the browser and lease the sweep read. */
const closeAccountBrowser = (row: AccountRow, reason: string) => closeBrowser(row, reason, true);

export { closeAccountBrowser, clearBrowserColumns, openRun as openBrowserRun, openRunId as openBrowserRunId, updateAccount as updateBrowserAccountRow };
