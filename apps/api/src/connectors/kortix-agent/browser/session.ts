/**
 * The session browser: an agent session browses in a Platinum browser instead
 * of the Chromium baked into its sandbox (workspace flag `platinum_browser`).
 *
 *   agent   the Browser connector's `open` (./tools.ts): with an account, that account's
 *           browser (./accounts.ts); with none, {@link openOwnSessionBrowser}
 *   box     boots with AGENT_BROWSER_PROVIDER=kortix (projects/lib/feature-flag-env.ts);
 *           every agent-browser command launches through `kortix secrets browser-plugin`
 *           (apps/cli/src/commands/browser-provider.ts), which calls {@link launchSessionBrowser}:
 *           the browser the connector opened, else the same own browser
 *   person  watches the browser live in the session's Cloud browser panel and takes control
 *           ({@link sessionBrowserLiveLink}, {@link takeOverSessionBrowser}, {@link releaseSessionBrowser})
 *   worker  {@link sweepSessionBrowsers}: a browser goes when its session ends or idles
 *   prompt  {@link prewarmSessionBrowserInBackground}: a person's prompt that asks for a website
 *           starts the session's own browser before the agent's first browser call
 *
 * Which browser a session gets, in this order:
 *   1. The Browser account whose lease this session holds (the connector's `open`
 *      granted it, through the gateway's grant and audience rules): the session
 *      browser IS that account's open browser. The launch never opens, binds or
 *      extends a lease; its CDP URL ends with the lease.
 *   2. The session's own browser: created on the first launch (or ahead of it, by a
 *      prewarm) with the workspace's browser defaults ({@link readWorkspaceBrowserDefaults}),
 *      no profile, kept until the session ends or the browser idles. While the session
 *      holds an account, its own browser is parked, not deleted ({@link parkOwnSessionBrowser}):
 *      closing the account returns agent-browser to it without a new create.
 *
 * The session's own browser is one `browser_account_runs` row with purpose
 * `session` and no account: the same runtime row, compute window and proxy feed
 * as an account's browser (./usage.ts). The row is written before the create,
 * with the browser id empty, so a create that outlives one launch (a cold start)
 * is picked up by the next launch through the same Idempotency-Key.
 *
 * Every browser is restricted CDP: the agent drives pages but cannot read
 * cookies or stored data, so a login typed by the credential plugin stays out
 * of the agent's reach (see the PR for the agent-browser command matrix).
 *
 * Anything that makes the cloud browser unusable answers `{kind: 'local'}`: the
 * plugin then starts the sandbox's own Chromium, as without the flag. Two
 * refusals are not fallbacks: an account that cannot pay (402, the sandbox
 * admission gate) and a Browser account the session asked for that is busy or
 * signed out (the session never browses as another identity instead).
 *
 * Billing: a cloud browser is a 2 vCPU / 2 GB / 10 GB sandbox to Kortix. Its
 * compute window (workload `browser`) is charged by the sandbox meter at the
 * sandbox rate (./usage.ts), and its managed-proxy bytes arrive in the
 * residential-proxy charge feed keyed by its sandbox id. A deployment with
 * billing off (self-host on its own Platinum key) is not charged.
 */
import { and, desc, eq, gt, inArray, isNull, lt, sql } from 'drizzle-orm';
import { browserAccountRuns, browserAccounts, connectorConnections, projectSessions, sessionSandboxes } from '@kortix/db';
import { accountDataBoundary } from '../../../accounts/data-boundary-core';
import { resolveFeatureFlag } from '../../../feature-flags/registry';
import { sessionMayUseCapability } from '../agent-capabilities-db';
import { logger } from '../../../lib/logger';
import { db } from '../../../shared/db';
import { metadataMerge, projectsView, updateProjectRowsReturning } from '../../../workspaces/rows';
import { BrowserAccountError, closeForCaller, requireFunded } from './accounts';
import { type BrowserActivity, browserActivity } from './activity';
import { CAPTCHA_CREATE_FIELD, captchaViewOf, type CaptchaView, type CaptchaWait, waitForCaptcha } from './captcha';
import { openRequest, readBrowserRequest, sweepBrowserRequests } from './handoff';
import { type AccountGate, asSessionBrowserError, currentBrowser, currentBrowserFor, openOwnRun, openRunOfBrowser, SessionBrowserError } from './session-context';
export { SessionBrowserError, type AccountGate } from './session-context';
export { sessionBrowserLiveLink, takeOverSessionBrowser, releaseSessionBrowser, requestHumanHandoff, type BrowserRequestAnswer } from './handoff';
import { asksForWebsite } from '@kortix/api-contract/browser-intent';
import { placeNextToBoxes } from './placement';
import { sandboxOwnershipMarker } from '../../../platform/sandbox-ownership';
import * as platinum from './platinum';
import { type BrowserSettings, DEFAULT_BROWSER_SETTINGS, browserCreateFields, settingsFromStored, settingsToStored } from './settings';
import { EU_BOUNDARY_COUNTRIES } from './site';
import { meterBrowserAlive, meterBrowserClosed, meterBrowserOpened } from './usage';

type RunRow = typeof browserAccountRuns.$inferSelect;

/** Where `project.metadata` keeps the workspace's browser defaults: `{country, settings}` (./settings.ts settingsToStored). */
export const BROWSER_DEFAULTS_METADATA_KEY = 'browser_defaults';
/**
 * A session's browser lives as long as its session: the defaults let one run
 * four hours in one go and pause after ten idle minutes. A paused browser is
 * deleted by the sweep; the next agent-browser command starts a new one.
 *
 * Its network is the datacenter's own (`none`) unless the workspace picks the
 * managed residential exit: measured on dev (2026-12-05), a residential create
 * took 2.6-12.8 s against 2.6 s direct, a first Wikipedia page 0.9-3.3 s (half
 * of them a block page) against 0.2-0.4 s, and every residential byte is billed.
 * The agent asks for the residential exit per site (`open` with network
 * `residential`, ./tools.ts). A Browser account keeps its own sticky exit.
 */
export const SESSION_BROWSER_DEFAULTS: Readonly<BrowserSettings> = Object.freeze({
  ...DEFAULT_BROWSER_SETTINGS,
  // No network asked: Platinum picks it per site (mode auto), or the datacenter network where auto is not granted.
  proxy: 'auto',
  idle_minutes: 10,
  max_minutes: 240,
});

/** How long one launch waits for Platinum: under agent-browser's 30 s launch read (CLI deadline 27 s). */
const LAUNCH_WAIT_MS = 20_000;
/** How long a launch warms a fresh browser's CDP before handing it over (inside the plugin's 27 s, after the create's 20 s at most). */
const CDP_WARM_MS = 6_000;
/** The CDP URL agent-browser connects with. A connection outlives its URL; a relaunch mints a new one. */
const CDP_TTL_SECONDS = 3_600;
/** A create still pending after this long gives the agent its own Chromium instead (a cold start takes up to ~60 s). */
const SLOW_CREATE_FALLBACK_MS = 90_000;
/** A create nobody finished in this long is abandoned: the sweep deletes what it left. */
const PENDING_ABANDON_MS = 3 * 60_000;
/**
 * How long launches answer `starting` while Platinum asks for a retry (its browser image is set up after a
 * release, ~2 min on 2026-12-06), before the sandbox's browser: the agent waits for the browser its person
 * watches instead of browsing where nobody can see it.
 */
const RETRY_LATER_MS = 4 * 60_000;
/** A launch that finds another caller's create in flight (a prewarm) asks again this often until the browser is recorded. */
const IN_FLIGHT_POLL_MS = 500;
/** A typical cold start, create to CDP (dev 2026-12-05, direct network, median of 22): what "Starting… (~N s)" counts down from. */
export const TYPICAL_START_MS = 5_000;

// ─── workspace defaults ────────────────────────────────────────────────────

/** The workspace's browser defaults: what a session's own browser is created with. */
export function readWorkspaceBrowserDefaults(projectMetadata: unknown): BrowserSettings {
  const meta = (projectMetadata && typeof projectMetadata === 'object' ? projectMetadata : {}) as Record<string, unknown>;
  const stored = meta[BROWSER_DEFAULTS_METADATA_KEY] as { country?: unknown; settings?: unknown } | undefined;
  if (!stored || typeof stored !== 'object') return { ...SESSION_BROWSER_DEFAULTS };
  const settings = (stored.settings && typeof stored.settings === 'object' ? stored.settings : {}) as Record<string, unknown>;
  const read = settingsFromStored(typeof stored.country === 'string' ? stored.country : SESSION_BROWSER_DEFAULTS.country, {
    proxy: SESSION_BROWSER_DEFAULTS.proxy,
    idle_minutes: SESSION_BROWSER_DEFAULTS.idle_minutes,
    max_minutes: SESSION_BROWSER_DEFAULTS.max_minutes,
    ...settings,
  });
  // A custom proxy's credentials live only on a Browser account (./proxy-credentials.ts): the workspace default never has one.
  return read.proxy === 'custom' ? { ...read, proxy: 'none', custom_proxy: null } : read;
}

/** Keep the workspace's browser defaults; the settings as stored, or null when the workspace is gone. */
export async function saveWorkspaceBrowserDefaults(projectId: string, settings: BrowserSettings): Promise<BrowserSettings | null> {
  const [row] = await updateProjectRowsReturning(eq(projectsView.projectId, projectId), {
    metadata: metadataMerge({ [BROWSER_DEFAULTS_METADATA_KEY]: settingsToStored(settings) }),
    updatedAt: new Date(),
  });
  return row ? readWorkspaceBrowserDefaults(row.metadata) : null;
}

/**
 * A person may watch: a member started the session in Kortix. A trigger, a
 * schedule, a channel or the API start sessions nobody watches; their browser
 * runs headless (same size and price, no window to draw).
 */
export function sessionIsAttended(session: { origin: string; initiatorType: string | null }): boolean {
  return session.origin === 'user' && (session.initiatorType === null || session.initiatorType === 'member');
}

/** The fields of POST /v1/browsers for a session's own browser. */
export function sessionBrowserCreateFields(settings: BrowserSettings, opts: { attended: boolean }): Record<string, unknown> {
  const fields = browserCreateFields(settings, { purpose: 'agent', customProxy: null, profile: false });
  if (!opts.attended) fields.headful = false;
  return fields;
}

// ─── launch: the provider plugin asks for the session's browser ────────────

export interface LaunchInput {
  projectId: string;
  accountId: string;
  sessionId: string;
  /** The person the session acts for (the session token's user). */
  userId: string | null;
  projectMetadata: unknown;
  /** Whether the session may still use a Browser account, by the connector's own call rule (the route asks the gateway's resolver). */
  mayUseAccount: AccountGate;
}

export type LaunchAnswer =
  | { kind: 'cloud'; cdp_url: string; run_id: string; browser: 'session' | 'account'; account: string | null; headful: boolean }
  | { kind: 'local'; reason: string; message: string };

function local(reason: string, message: string): LaunchAnswer {
  return { kind: 'local', reason, message };
}

interface SessionRow {
  sessionId: string;
  accountId: string;
  projectId: string;
  origin: string;
  initiatorType: string | null;
  createdBy: string | null;
}

async function loadSession(projectId: string, sessionId: string): Promise<SessionRow> {
  const [row] = await db
    .select({
      sessionId: projectSessions.sessionId,
      accountId: projectSessions.accountId,
      projectId: projectSessions.projectId,
      origin: projectSessions.origin,
      initiatorType: projectSessions.initiatorType,
      createdBy: projectSessions.createdBy,
    })
    .from(projectSessions)
    .where(and(eq(projectSessions.projectId, projectId), eq(projectSessions.sessionId, sessionId)))
    .limit(1);
  if (!row) throw new SessionBrowserError(404, 'session_not_found', 'Session not found in this workspace.');
  return row as SessionRow;
}

/**
 * The browser for one agent-browser launch in this session: a fresh CDP URL to
 * the session's cloud browser, or `local` when the cloud browser cannot be
 * used. Throws `session_browser_starting` while Platinum is still starting
 * it (the next launch picks the same browser up).
 */
export async function launchSessionBrowser(input: LaunchInput): Promise<LaunchAnswer> {
  if (!resolveFeatureFlag(input.projectMetadata, 'platinum_browser')) {
    return local('flag_off', 'The Agent browser is off for this workspace. Using the browser inside the sandbox.');
  }
  // Bots v1: a session whose agent's list leaves out `browser`. True with `kortix_v2_ux` off or no per-agent list.
  if (!(await sessionMayUseCapability(input.projectId, input.sessionId, 'browser'))) {
    return local('agent_off', 'This agent may not use the Agent browser. Using the browser inside the sandbox.');
  }
  if (!platinum.browsersConfigured()) {
    return local('not_configured', 'This deployment has no Agent browsers. Using the browser inside the sandbox.');
  }
  // Three independent reads, one round trip: the session, the funds check, the account it holds.
  const [session, , held] = await Promise.all([
    loadSession(input.projectId, input.sessionId),
    admit(input.accountId),
    // 1: a Browser account this session holds. Only the connector's `open` (through the gateway, its grant and audience
    // rules) gives a session an account's lease; the launch never opens, binds or extends one. It hands out a CDP URL to the
    // browser that lease already holds, valid no longer than the lease.
    accountForSession(input.projectId, input.sessionId),
  ]);
  // An account the session may no longer use (grant revoked, audience narrowed): its own browser instead, never the account's.
  const account = held && (await input.mayUseAccount(held.connectionId)) ? held : null;
  if (account) {
    const browser = account.platinumBrowserId ? await platinum.getBrowser(account.platinumBrowserId).catch(() => null) : null;
    // An idle-paused account browser the session still holds is resumed by this launch (agent-browser reconnecting).
    if (!account.platinumBrowserId || !browser || !(platinum.LIVE_BROWSER_STATUSES.has(browser.status) || platinum.isPausedStatus(browser.status))) {
      // The session asked for this identity: never browse as someone else instead.
      throw new SessionBrowserError(409, 'session_browser_account_not_open', `“${account.label}” is not open. Open it again: kortix connectors call kortix-browser open`);
    }
    const ttl = Math.max(60, Math.floor((account.leaseExpiresAt.getTime() - Date.now()) / 1000));
    const cdp = await platinum.mintCdpUrlForUse(account.platinumBrowserId, ttl, { status: browser.status, admit: () => requireFunded(input.accountId) }).catch((error) => {
      if (platinum.notReadyYet(error)) {
        throw new SessionBrowserError(409, 'session_browser_starting', 'The account’s browser is restarting. Run the command again in 15 seconds.', { retry_after_seconds: 15 });
      }
      throw asSessionBrowserError(error);
    });
    const run = await openRunOfBrowser(account.browserAccountId);
    if (run) await meterBrowserAlive(run);
    // The session's own browser stays parked (no client, so it idles out by its own timeout): closing the account comes back to it.
    return { kind: 'cloud', cdp_url: cdp.cdp_url, run_id: run ?? '', browser: 'account', account: account.label, headful: browser.headful ?? false };
  }

  // 2: the session's own browser.
  return ownBrowser(session, input);
}

/**
 * A cloud browser is billed like a sandbox of its size, so it is admitted like one:
 * the account that cannot start a session gets the same 402 here (no silent fallback).
 */
async function admit(accountId: string): Promise<void> {
  try {
    await requireFunded(accountId);
  } catch (error) {
    if (error instanceof BrowserAccountError) throw new SessionBrowserError(error.status, error.code, error.message, error.details);
    throw error;
  }
}

/** The network an agent asks for its session's own browser: the datacenter's own, or the managed residential exit. */
export type OwnBrowserNetwork = 'direct' | 'residential';

/**
 * The session's own browser (created with the workspace's defaults), or `local` when it cannot be used.
 * `network`: the agent's request for this browser; a running browser on the other network is replaced.
 */
async function ownBrowser(
  session: SessionRow,
  input: Pick<LaunchInput, 'accountId' | 'userId' | 'projectMetadata'>,
  network?: OwnBrowserNetwork,
): Promise<LaunchAnswer> {
  const boundary = await accountDataBoundary(input.accountId).catch(() => null);
  const defaults = readWorkspaceBrowserDefaults(input.projectMetadata);
  const settings: BrowserSettings = network ? { ...defaults, proxy: network === 'residential' ? 'managed' : 'none', custom_proxy: null } : defaults;
  // The same rule the settings save applies (./settings.ts), again here: a value saved before the boundary was on.
  if (boundary === 'eu' && (!EU_BOUNDARY_COUNTRIES.has(settings.country) || (settings.region !== null && !settings.region.startsWith('eu-')))) {
    return local('data_boundary', 'This workspace keeps its data in the EU and its browser country or region is outside it. Pick an EU country and region in Settings → Browser. Using the browser inside the sandbox.');
  }
  const attended = sessionIsAttended(session);
  try {
    return await ensureOwnBrowser(session, input, settings, attended, { network, deadline: Date.now() + LAUNCH_WAIT_MS });
  } catch (error) {
    if (error instanceof SessionBrowserError) throw error;
    if (error instanceof platinum.BrowserPlatformError) {
      logPlatformFailure('session browser create failed', error);
      return local(`platinum_${error.code ?? error.status}`, `The Agent browser could not start (${platformReason(error)}). Using the browser inside the sandbox.`);
    }
    throw error;
  }
}

/**
 * The Browser connector's `open` with no account: the session's own Platinum
 * browser, fresh, with no saved login. It is the browser agent-browser in the
 * session launches into, and the one the session's Cloud browser panel shows.
 * One browser per session: while the session holds a Browser account's
 * browser, the answer names it and the call that comes next.
 */
export async function openOwnSessionBrowser(input: {
  projectId: string;
  sessionId: string;
  userId: string | null;
  network?: OwnBrowserNetwork;
}): Promise<Extract<LaunchAnswer, { kind: 'cloud' }>> {
  if (!platinum.browsersConfigured()) {
    throw new SessionBrowserError(503, 'session_browser_unavailable', 'This deployment has no Agent browsers. Browse with agent-browser: it uses the browser inside this computer.');
  }
  const [project] = await db
    .select({ accountId: projectsView.accountId, metadata: projectsView.metadata })
    .from(projectsView)
    .where(eq(projectsView.projectId, input.projectId))
    .limit(1);
  if (!project) throw new SessionBrowserError(404, 'session_not_found', 'Session not found in this workspace.');
  const session = await loadSession(input.projectId, input.sessionId);
  const held = await accountForSession(input.projectId, input.sessionId);
  if (held) {
    throw new SessionBrowserError(
      409,
      'session_browser_account_open',
      `This session has the Browser account “${held.label}” open, and a session has one browser. Use it: open --account "${held.label}". For a browser with no saved login, call close --account "${held.label}" first.`,
    );
  }
  await admit(project.accountId);
  const answer = await ownBrowser(session, { accountId: project.accountId, userId: input.userId, projectMetadata: project.metadata }, input.network);
  if (answer.kind === 'local') {
    throw new SessionBrowserError(503, 'session_browser_unavailable', `${answer.message.replace(/ Using the browser inside the sandbox\.$/, '')} Browse with agent-browser for now: it uses the browser inside this computer.`, {
      reason: answer.reason,
    });
  }
  return answer;
}

/** The Browser connector's `close` with no account: the session's own browser is deleted. */
export async function closeOwnSessionBrowser(input: { sessionId: string }): Promise<{ closed: boolean }> {
  const run = await openOwnRun(input.sessionId);
  if (!run) return { closed: false };
  // The agent waits only for the run to close: Platinum deletes the browser after the answer.
  await closeOwnRun(run, 'closed', { deleteBrowser: true, deleteAfter: true });
  return { closed: true };
}

// ─── ahead of the agent: prewarm, and parking while an account is open ─────

/**
 * Start the session's own browser when a person's prompt asks for a website,
 * so the agent's first browser call finds it running instead of waiting for a
 * cold start (dev 2026-12-05: ~5 s of create, hidden behind the model's first
 * steps). Only for a person's prompt (`userId`; never a trigger, a schedule, a
 * channel or another agent), only with the Platinum browser on, and only when
 * the session has no browser yet and holds no Browser account. It never fails
 * or delays the prompt. A prewarmed browser nobody uses costs at most its idle
 * timeout (10 minutes by default): Platinum pauses it, the sweep deletes it.
 */
export function prewarmSessionBrowserInBackground(input: PrewarmInput & { text: string }): void {
  if (!input.userId || !resolveFeatureFlag(input.projectMetadata, 'platinum_browser') || !platinum.browsersConfigured()) return;
  if (!asksForWebsite(input.text)) return;
  // After the handler returns its response: the prompt never waits on Platinum.
  setImmediate(() => {
    prewarmSessionBrowser(input).catch((error) =>
      logger.info('[session-browser] prewarm stopped', { session_id: input.sessionId, error: error instanceof Error ? error.message.slice(0, 200) : String(error) }),
    );
  });
}

export interface PrewarmInput {
  projectId: string;
  sessionId: string;
  /** The Kortix account the browser is billed to. */
  accountId: string;
  /** The person whose prompt asked for a website. */
  userId: string | null;
  projectMetadata: unknown;
}

/** The prewarm itself: `started` when it created (or found created) the session's own browser. */
export async function prewarmSessionBrowser(input: PrewarmInput): Promise<'started' | 'skipped'> {
  const startedAt = Date.now();
  const [session, held, run] = await Promise.all([
    loadSession(input.projectId, input.sessionId),
    accountForSession(input.projectId, input.sessionId),
    openOwnRun(input.sessionId),
  ]);
  // A browser already runs or starts, or the session browses as an account: nothing to warm.
  if (held || run) return 'skipped';
  try {
    await requireFunded(input.accountId);
  } catch {
    return 'skipped';
  }
  const answer = await ownBrowser(session, input);
  logger.info('[session-browser] prewarmed', { session_id: input.sessionId, kind: answer.kind, ms: Date.now() - startedAt });
  return answer.kind === 'cloud' ? 'started' : 'skipped';
}

/**
 * The session opened a Browser account: its own browser is parked, not
 * deleted. Its CDP clients are cut off ({@link platinum.dropCdpClients}), so
 * agent-browser's next command launches again and gets the account's browser.
 * The parked browser keeps its pages; with no client it pauses at its idle
 * timeout and the sweep deletes it. Closing the account before then returns
 * agent-browser to it without a new create (dev 2026-12-05: 9.3 s cold before).
 */
export async function parkOwnSessionBrowser(sessionId: string): Promise<boolean> {
  const run = await openOwnRun(sessionId);
  if (!run?.platinumBrowserId) return false;
  try {
    await platinum.dropCdpClients(run.platinumBrowserId);
    return true;
  } catch (error) {
    // Paused, restarting or gone: it has no client to cut off.
    logger.info('[session-browser] own browser not parked', { run_id: run.runId, error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    return false;
  }
}

function platformReason(error: platinum.BrowserPlatformError): string {
  if (error.status === 429 || error.code === 'pool_exceeded' || error.code === 'quota_exceeded') return 'no capacity right now';
  if (error.code === 'browser_template_unavailable') return 'the browser service is setting up an update';
  if (error.code === 'residential_proxy_requires_payment' || error.code === 'residential_proxy_unavailable') return 'the residential network is not available';
  if (error.code === 'proxy_exit_unreachable' || error.code === 'proxy_unreachable') return 'the proxy does not answer';
  return error.code ?? `HTTP ${error.status}`;
}

function logPlatformFailure(what: string, error: unknown): void {
  logger.warn(`[session-browser] ${what}`, {
    status: error instanceof platinum.BrowserPlatformError ? error.status : null,
    code: error instanceof platinum.BrowserPlatformError ? error.code : null,
    error: error instanceof Error ? error.message.slice(0, 300) : String(error),
  });
}

function platinumMetadata(session: SessionRow, runId: string): Record<string, string> {
  return {
    kortix_workspace: session.accountId,
    kortix_project: session.projectId,
    kortix_session: session.sessionId.slice(0, 512),
    kortix_purpose: 'session',
    kortix_run: runId,
  };
}

/** "Starting… (~N s)": what a launch that cannot wait any longer tells the agent, counted from the run's start. */
function startingError(run: RunRow): SessionBrowserError {
  const elapsed = Date.now() - run.openedAt.getTime();
  const left = elapsed < TYPICAL_START_MS ? Math.max(1, Math.ceil((TYPICAL_START_MS - elapsed) / 1000)) : 10;
  return new SessionBrowserError(
    409,
    'session_browser_starting',
    `Starting the Agent browser… (~${left} s). Run the command again: it picks up the same browser.`,
    { retry_after_seconds: left },
  );
}

/** Whether a running browser is on the network asked for: `managed` is the residential exit, anything else direct. */
function onNetwork(browser: platinum.PlatinumBrowser, network: OwnBrowserNetwork): boolean {
  const type = (browser.proxy as { type?: unknown } | null | undefined)?.type;
  return (type === 'managed') === (network === 'residential');
}

async function ensureOwnBrowser(
  session: SessionRow,
  input: Pick<LaunchInput, 'userId' | 'projectMetadata'>,
  settings: BrowserSettings,
  attended: boolean,
  opts: { network?: OwnBrowserNetwork; deadline: number },
): Promise<LaunchAnswer> {
  let run = await openOwnRun(session.sessionId);
  if (run?.platinumBrowserId) {
    const browserId = run.platinumBrowserId;
    // The state and a fresh URL in one round trip: a running browser (the common case, a prewarmed one) needs both.
    const [browser, minted] = await Promise.all([
      platinum.getBrowser(browserId),
      platinum.mintCdpUrl(browserId, CDP_TTL_SECONDS).then(
        (cdp) => ({ cdp, error: null }),
        (error: unknown) => ({ cdp: null, error }),
      ),
    ]);
    const otherNetwork = !!browser && !!opts.network && !onNetwork(browser, opts.network);
    if (browser && platinum.LIVE_BROWSER_STATUSES.has(browser.status) && !otherNetwork) {
      if (!minted.cdp) {
        if (platinum.notReadyYet(minted.error)) {
          throw new SessionBrowserError(409, 'session_browser_starting', 'Starting the Agent browser… (~15 s): it is restarting. Run the command again in 15 seconds.', {
            retry_after_seconds: 15,
          });
        }
        throw minted.error;
      }
      await meterBrowserAlive(run.runId);
      return { kind: 'cloud', cdp_url: minted.cdp.cdp_url, run_id: run.runId, browser: 'session', account: null, headful: browser.headful ?? attended };
    }
    // Paused at its idle timeout, deleted at its hard stop, failed, or on the other network than asked: start a new one.
    const reason = otherNetwork ? 'network_changed' : browser ? `browser_${browser.status}` : 'browser_gone';
    await closeOwnRun(run, reason, { deleteBrowser: !!browser && browser.status !== 'deleted' });
    run = null;
  }
  // Next to the session's box unless the workspace names a region: every command is a round trip between them.
  // Looked up while the run row is written.
  // CAPTCHAs solved where Platinum grants it (./captcha.ts).
  const fields = placeNextToBoxes({ ...sessionBrowserCreateFields(settings, { attended }), ...CAPTCHA_CREATE_FIELD }, session.projectId, input.projectMetadata);
  if (!run) {
    // One open run per session (partial unique index): a concurrent launch reads the winner's row.
    const [inserted] = await db
      .insert(browserAccountRuns)
      .values({
        browserAccountId: null,
        accountId: session.accountId,
        projectId: session.projectId,
        sessionId: session.sessionId,
        userId: input.userId,
        purpose: 'session',
        platinumBrowserId: null,
      })
      .onConflictDoNothing()
      .returning();
    run = inserted ?? (await openOwnRun(session.sessionId));
    if (!run) throw new SessionBrowserError(409, 'session_browser_starting', 'Starting the Agent browser… (~5 s). Run the command again.', { retry_after_seconds: 5 });
    if (run.platinumBrowserId) return ensureOwnBrowser(session, input, settings, attended, opts);
  }
  if (Date.now() - run.openedAt.getTime() > SLOW_CREATE_FALLBACK_MS) {
    // A create that has not answered in 90 s (Platinum down or overloaded): stop
    // waiting, so the agent is not told `starting` forever.
    await closeOwnRun(run, 'create_too_slow', { deleteBrowser: false });
    return local('platinum_slow', 'The Agent browser did not start in 90 seconds. Using the browser inside the sandbox.');
  }

  let browser: platinum.PlatinumBrowser;
  try {
    browser = await platinum.createBrowser({
      profileId: null,
      fields: await fields,
      maxDurationMinutes: settings.max_minutes,
      metadata: { ...platinumMetadata(session, run.runId), 'kortix.managed': await sandboxOwnershipMarker() },
      idempotencyKey: `kortix-session-browser-${run.runId}`,
      waitMs: Math.max(1_000, opts.deadline - Date.now()),
      // agent-browser waits ~30 s for a launch: a template copy is asked about again by the next launch (same key).
      replicatingBudgetMs: 0,
    });
  } catch (error) {
    if (platinum.replicating(error)) {
      throw new SessionBrowserError(
        409,
        'session_browser_starting',
        'Starting the Agent browser… (~60 s): it is being prepared in this region, its first use there. Run the command again: it picks up the same browser.',
        { retry_after_seconds: error.details.retryAfterS ?? 15, preparing_region: true },
      );
    }
    if (error instanceof platinum.BrowserPlatformError && error.code === 'in_progress') {
      // Another caller's create is running (a prewarm, a second command): use its browser once it is recorded.
      if (await ownBrowserRecorded(run.runId, opts.deadline)) return ensureOwnBrowser(session, input, settings, attended, opts);
      throw startingError(run);
    }
    if (platinum.stillStarting(error)) throw startingError(run);
    if (platinum.retryLater(error)) {
      // Nothing was made: the run closes, the next launch tries again. Until RETRY_LATER_MS after the first such
      // answer the agent is told `starting`; past it, the error goes on and the sandbox's browser takes over.
      await closeOwnRun(run, 'create_retry', { deleteBrowser: false });
      const since = await retryingSince(session.sessionId);
      if (since !== null && Date.now() - since < RETRY_LATER_MS) {
        throw new SessionBrowserError(409, 'session_browser_starting', `Starting the Agent browser… (~${error.details.retryAfterS ?? 30} s): ${platformReason(error)}. Run the command again.`, {
          retry_after_seconds: Math.min(60, error.details.retryAfterS ?? 30),
        });
      }
      throw error;
    }
    // A create Platinum refused leaves no browser behind: the run closes, the next launch tries again.
    await closeOwnRun(run, 'create_failed', { deleteBrowser: false });
    throw error;
  }
  const [updated] = await db
    .update(browserAccountRuns)
    .set({ platinumBrowserId: browser.id, platinumSandboxId: browser.sandbox_id ?? null })
    .where(eq(browserAccountRuns.runId, run.runId))
    .returning();
  const cdpUrl = browser.cdp_url ?? (await platinum.mintCdpUrl(browser.id, CDP_TTL_SECONDS)).cdp_url;
  const opened = updated ?? run;
  const [, warm] = await Promise.all([
    // Platinum bills from the browser's hand-out (platinum.billedFrom): the window opens there, as for an account's browser.
    (async () => {
      const times = browser.sandbox_id ? await platinum.getSandboxTimes(browser.sandbox_id).catch(() => null) : null;
      await meterBrowserOpened(opened, null, platinum.billedFrom(browser, times?.startedAt ?? null));
    })(),
    // A fresh browser can answer slower than agent-browser's 5 s connect for its first seconds: warm it first.
    platinum.warmCdp(cdpUrl, { budgetMs: CDP_WARM_MS }),
  ]);
  if (!warm) logger.info('[session-browser] the new browser was still slow after the warm-up', { run_id: run.runId });
  return { kind: 'cloud', cdp_url: cdpUrl, run_id: run.runId, browser: 'session', account: null, headful: browser.headful ?? attended };
}

/** Wait until another caller's create records its browser on the run; false when the deadline passes or the run closed. */
/** When this session's launches began to be told to retry (the oldest `create_retry` run in the last 10 minutes), or null. */
async function retryingSince(sessionId: string): Promise<number | null> {
  const [first] = await db
    .select({ openedAt: browserAccountRuns.openedAt })
    .from(browserAccountRuns)
    .where(and(eq(browserAccountRuns.sessionId, sessionId), eq(browserAccountRuns.closeReason, 'create_retry'), gt(browserAccountRuns.openedAt, new Date(Date.now() - 10 * 60_000))))
    .orderBy(browserAccountRuns.openedAt)
    .limit(1);
  return first ? first.openedAt.getTime() : null;
}

async function ownBrowserRecorded(runId: string, deadline: number): Promise<boolean> {
  while (Date.now() + IN_FLIGHT_POLL_MS < deadline) {
    await platinum.sleep(IN_FLIGHT_POLL_MS);
    const [row] = await db
      .select({ browserId: browserAccountRuns.platinumBrowserId, closedAt: browserAccountRuns.closedAt })
      .from(browserAccountRuns)
      .where(eq(browserAccountRuns.runId, runId))
      .limit(1);
    if (!row || row.closedAt) return false;
    if (row.browserId) return true;
  }
  return false;
}

/** Delete the run's browser (reading its usage first), close the run and its compute window. Each step tolerates "already gone". */
async function closeOwnRun(run: RunRow, reason: string, opts: { deleteBrowser: boolean; deleteAfter?: boolean }): Promise<void> {
  const later = !!(opts.deleteAfter && opts.deleteBrowser && run.platinumBrowserId);
  let usage: platinum.BrowserUsage | null = null;
  if (run.platinumBrowserId && opts.deleteBrowser && !later) {
    usage = await platinum.getBrowser(run.platinumBrowserId).then((b) => b?.usage ?? null).catch(() => null);
    await platinum.deleteBrowser(run.platinumBrowserId);
  }
  if (!run.platinumBrowserId) {
    // A create still in flight, or one whose answer was lost: find it by its tag.
    for (const stray of await platinum.listBrowsers({ kortix_run: run.runId }).catch(() => [])) {
      if (stray.status !== 'deleted') await platinum.deleteBrowser(stray.id).catch(() => {});
    }
  }
  const [closed] = await db
    .update(browserAccountRuns)
    .set({
      closedAt: new Date(),
      closeReason: reason.slice(0, 32),
      ...(usage && Number.isFinite(usage.residential_bytes) ? { proxyBytes: Math.max(0, Math.round(usage.residential_bytes)) } : {}),
    })
    .where(and(eq(browserAccountRuns.runId, run.runId), isNull(browserAccountRuns.closedAt)))
    .returning({ runId: browserAccountRuns.runId });
  if (closed) await meterBrowserClosed(closed.runId);
  if (later && closed) {
    // `deleteAfter`: the run is closed (a next launch starts a new browser); its browser goes after the caller's answer,
    // its proxy bytes read first. A delete that fails leaves a stray the sweep deletes.
    const browserId = run.platinumBrowserId!;
    void (async () => {
      const after = await platinum.getBrowser(browserId).then((b) => b?.usage ?? null).catch(() => null);
      await platinum.deleteBrowser(browserId);
      if (after && Number.isFinite(after.residential_bytes)) {
        await db.update(browserAccountRuns).set({ proxyBytes: Math.max(0, Math.round(after.residential_bytes)) }).where(eq(browserAccountRuns.runId, run.runId));
      }
    })().catch((error) => logger.warn('[session-browser] delete after close failed; the sweep deletes it', { runId: run.runId, error: String(error).slice(0, 200) }));
  }
}

// ─── accounts: the session browser IS the account's browser ────────────────

interface SessionAccount {
  browserAccountId: string;
  connectionId: string;
  platinumBrowserId: string | null;
  label: string;
  leaseExpiresAt: Date;
}

/** The Browser account whose agent lease this session holds now (granted by the connector's `open`), with the lease's end. */
async function accountForSession(projectId: string, sessionId: string): Promise<SessionAccount | null> {
  const now = new Date();
  const [held] = await db
    .select({
      browserAccountId: browserAccounts.browserAccountId,
      connectionId: browserAccounts.connectionId,
      platinumBrowserId: browserAccounts.platinumBrowserId,
      label: connectorConnections.label,
      leaseExpiresAt: browserAccounts.leaseExpiresAt,
    })
    .from(browserAccounts)
    .innerJoin(connectorConnections, eq(connectorConnections.connectionId, browserAccounts.connectionId))
    .where(
      and(
        eq(browserAccounts.projectId, projectId),
        eq(browserAccounts.leaseHolder, `session:${sessionId}`),
        eq(browserAccounts.leaseKind, 'agent'),
        gt(browserAccounts.leaseExpiresAt, now),
        sql`${connectorConnections.status} <> 'revoked'`,
      ),
    )
    .limit(1);
  return held?.leaseExpiresAt && held.connectionId ? { ...held, connectionId: held.connectionId, leaseExpiresAt: held.leaseExpiresAt } : null;
}

// ─── close: `agent-browser close` ───────────────────────────────────────────

/** `agent-browser close` in the session: its own browser is deleted; an account's is saved and closed. */
export async function closeSessionBrowser(input: { projectId: string; sessionId: string; userId: string | null; runId: string }): Promise<{ closed: boolean }> {
  const [run] = await db
    .select()
    .from(browserAccountRuns)
    .where(and(eq(browserAccountRuns.runId, input.runId), eq(browserAccountRuns.projectId, input.projectId), eq(browserAccountRuns.sessionId, input.sessionId)))
    .limit(1);
  if (!run || run.closedAt) return { closed: false };
  if (run.purpose === 'session') {
    // agent-browser closes the browser it leaves when it relaunches into a Browser account the session opened:
    // that browser is parked (parkOwnSessionBrowser), and closing the account returns to it.
    if (await accountForSession(input.projectId, input.sessionId)) return { closed: false };
    await closeOwnRun(run, 'closed', { deleteBrowser: true });
    return { closed: true };
  }
  if (run.purpose === 'agent' && run.browserAccountId) {
    const [account] = await db
      .select({ connectionId: browserAccounts.connectionId })
      .from(browserAccounts)
      .where(eq(browserAccounts.browserAccountId, run.browserAccountId))
      .limit(1);
    if (account?.connectionId) {
      const result = await closeForCaller({
        projectId: input.projectId,
        connectionId: account.connectionId,
        caller: { sessionId: input.sessionId, userId: input.userId },
        save: true,
      });
      return { closed: result.closed };
    }
  }
  return { closed: false };
}

// ─── the person's view ──────────────────────────────────────────────────────

export interface SessionBrowserView {
  kind: 'session' | 'account';
  /** `starting` while the create runs; then Platinum's status. */
  state: string;
  account: string | null;
  headful: boolean;
  country: string | null;
  proxy: string;
  takeover: null | { active: boolean; instructions: string | null; expires_at: string | null };
  /**
   * While `state` is `starting`: when the start began (ISO) and how long one
   * typically takes, for a "Starting… (~N s)" countdown. Null otherwise.
   */
  starting: null | { since: string; typical_seconds: number };
  /** The agent asked for the person (`request_human`) and waits: what for, until when. */
  request: null | { id: string; reason: string; requested_at: string; expires_at: string };
  /** CAPTCHA solving in this browser and its latest challenge, read from Platinum. Null until the browser runs. */
  captcha: CaptchaView | null;
  /** What the browser does now, in one line (./activity.ts). The page is read for a person's view only. Null when nothing is known. */
  activity: BrowserActivity | null;
}

/** What the session's browser is now, for the Platinum browser panel and `kortix browser status`. No link, no Platinum id. */
export async function sessionBrowserView(input: {
  projectId: string;
  sessionId: string;
  projectMetadata: unknown;
  /** A person asking (the panel); absent for the session's own box. */
  mayUseAccount?: AccountGate;
}): Promise<SessionBrowserView | null> {
  const current = input.mayUseAccount
    ? await currentBrowserFor(input.projectId, input.sessionId, input.mayUseAccount)
    : await currentBrowser(input.projectId, input.sessionId);
  if (!current) return null;
  const settings = readWorkspaceBrowserDefaults(input.projectMetadata);
  const typical_seconds = Math.round(TYPICAL_START_MS / 1000);
  if (!current.browserId) {
    return {
      kind: current.kind,
      state: 'starting',
      account: current.account,
      headful: settings.display === 'headful',
      country: settings.country,
      proxy: settings.proxy,
      takeover: null,
      starting: current.openedAt ? { since: current.openedAt.toISOString(), typical_seconds } : null,
      request: null,
      captcha: null,
      activity: null,
    };
  }
  // The browser, its captcha report and the agent's open request at once: none needs another's answer,
  // and each Platinum read is a round trip to the browser's region. Every Kortix browser asks for captcha
  // auto (CAPTCHA_CREATE_FIELD), so the report is asked for with the browser and dropped when the browser
  // has captcha off.
  const captchaReport = platinum.captchaReport(current.browserId);
  const [browser, pending] = await Promise.all([
    platinum.getBrowser(current.browserId).catch(() => null),
    readBrowserRequest(input.sessionId),
  ]);
  const handoff = browser?.handoff ?? null;
  const proxy = browser?.proxy as { type?: unknown; country?: unknown } | null | undefined;
  // The page only for a person (the agent knows its own), only on a running browser (a connection wakes a paused one).
  const readPage = !!input.mayUseAccount && browser?.status === 'running' && handoff?.status !== 'active';
  const [captcha, page] = await Promise.all([
    browser ? captchaViewOf(browser, captchaReport).catch(() => null) : null,
    readPage ? platinum.currentPage(current.browserId).catch(() => null) : null,
  ]);
  const request = openRequest(pending, handoff);
  return {
    kind: current.kind,
    state: browser?.status ?? 'deleted',
    account: current.account,
    headful: browser?.headful ?? false,
    country: typeof proxy?.country === 'string' ? proxy.country : (current.kind === 'session' ? settings.country : null),
    proxy: browser?.mode === 'auto' ? 'auto' : proxy ? (proxy.type === 'managed' ? 'managed' : 'custom') : 'none',
    takeover: handoff ? { active: handoff.status === 'active', instructions: handoff.instructions ?? null, expires_at: handoff.expires_at ?? null } : null,
    starting: browser?.status === 'starting' && current.openedAt ? { since: current.openedAt.toISOString(), typical_seconds } : null,
    request,
    captcha,
    activity: browser ? browserActivity({ handoff, request, captcha, page, now: new Date() }) : null,
  };
}

/** The session's running browser's CAPTCHA state, for the connector's answers. Null without one. */
export async function sessionCaptchaState(projectId: string, sessionId: string): Promise<CaptchaView | null> {
  const current = await currentBrowser(projectId, sessionId);
  if (!current?.browserId) return null;
  const browser = await platinum.getBrowser(current.browserId).catch(() => null);
  if (!browser || !platinum.LIVE_BROWSER_STATUSES.has(browser.status)) return null;
  return captchaViewOf(browser).catch(() => null);
}

/**
 * `wait_captcha`: wait (at most `timeoutMs`) until the browser agent-browser in this session drives
 * (its own or an account's) has finished solving its latest captcha. Null: no live browser, or a
 * browser without captcha auto (the caller reads that from {@link sessionCaptchaState}).
 */
export async function waitSessionCaptcha(projectId: string, sessionId: string, timeoutMs?: number): Promise<CaptchaWait | { view: CaptchaView | null; state: null }> {
  const current = await currentBrowser(projectId, sessionId);
  if (!current?.browserId) return { view: null, state: null };
  const browser = await platinum.getBrowser(current.browserId).catch(() => null);
  if (!browser || !platinum.LIVE_BROWSER_STATUSES.has(browser.status)) return { view: null, state: null };
  if (browser.captcha?.solve !== 'auto') return { view: await captchaViewOf(browser).catch(() => null), state: null };
  const browserId = browser.id;
  return waitForCaptcha(() => platinum.captchaReport(browserId), { timeoutMs });
}

/** The connector's `status` with no account: the session's browser as the agent sees it, or null. */
export async function sessionBrowserForAgent(input: { projectId: string; sessionId: string }): Promise<SessionBrowserView | null> {
  const [project] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, input.projectId)).limit(1);
  return sessionBrowserView({ projectId: input.projectId, sessionId: input.sessionId, projectMetadata: project?.metadata ?? null });
}

// ─── files: the connector's upload_file and downloads ─────────────────────

/**
 * The largest file each way that Kortix carries. In: a connector call carries it as base64
 * (connectors/attachments.ts stages up to 25 MB); the browser's own limit is Platinum's, and a file
 * over it gets Platinum's 413, which names the limit. Out: the file comes back as base64 inside the
 * call's answer, once (server.ts toolResult keeps it out of the text), under the gateway's 64 MB answer cap
 * (gateway.ts): 40 MB is 53.3 MB of base64.
 */
export const BROWSER_UPLOAD_MAX_BYTES = 25 * 2 ** 20;
export const BROWSER_DOWNLOAD_MAX_BYTES = 40 * 2 ** 20;

/** The browser agent-browser in this session drives: an account's it holds, or its own. */
async function browserForFiles(projectId: string, sessionId: string): Promise<string> {
  const current = await currentBrowser(projectId, sessionId);
  if (!current?.browserId) {
    throw new SessionBrowserError(409, 'session_browser_none', 'No browser is open in this session: open the page first (agent-browser open <url>).');
  }
  return current.browserId;
}

function asFilesError(error: unknown): Error {
  if (error instanceof platinum.BrowserPlatformError) {
    if (error.code === 'file_not_found') return new SessionBrowserError(404, 'browser_file_not_found', 'The browser has no file of that name: list them with downloads.');
    if (error.code === 'bad_name') return new SessionBrowserError(400, 'browser_file_bad_name', 'name: one file name, without a slash, a leading dot or a control character.');
    // A Platinum without the files API answers its own 404, with no code of the browser's.
    if (error.status === 404 && (!error.code || error.code === 'not_found')) {
      return new SessionBrowserError(501, 'browser_files_unavailable', 'This browser cannot pass files yet. A file that needs no sign-in: fetch it with curl. Otherwise ask the person (request_human).');
    }
    if (error.status === 413) return new SessionBrowserError(413, 'browser_file_too_large', `Over the browser's upload limit: ${error.message.replace(/^Platinum \S+ \S+: /, '')}`);
  }
  return asSessionBrowserError(error);
}

/** `upload_file`: put a workspace file into the session's browser; its path there is for `agent-browser upload`. */
export async function putSessionBrowserFile(input: { projectId: string; sessionId: string; name: string; bytes: Uint8Array<ArrayBuffer> }): Promise<platinum.BrowserFile & { path: string }> {
  const browserId = await browserForFiles(input.projectId, input.sessionId);
  try {
    return await platinum.putBrowserUpload(browserId, input.name, input.bytes);
  } catch (error) {
    throw asFilesError(error);
  }
}

/** `downloads` with no name: what the session's browser downloaded, and what it is still downloading. */
export async function sessionBrowserDownloads(input: { projectId: string; sessionId: string }): ReturnType<typeof platinum.listBrowserDownloads> {
  const browserId = await browserForFiles(input.projectId, input.sessionId);
  try {
    return await platinum.listBrowserDownloads(browserId);
  } catch (error) {
    throw asFilesError(error);
  }
}

/** `downloads` with a name: that file's bytes. Larger than BROWSER_DOWNLOAD_MAX_BYTES is refused before it is read. */
export async function sessionBrowserDownload(input: { projectId: string; sessionId: string; name: string }): Promise<platinum.BrowserFile & { bytes: Uint8Array }> {
  const browserId = await browserForFiles(input.projectId, input.sessionId);
  try {
    const { downloads } = await platinum.listBrowserDownloads(browserId);
    const file = downloads.find((d) => d.name === input.name);
    if (!file) throw new SessionBrowserError(404, 'browser_file_not_found', `The browser has no download named "${input.name}". It has: ${downloads.map((d) => d.name).slice(0, 20).join(', ') || 'none'}.`);
    if (file.size > BROWSER_DOWNLOAD_MAX_BYTES) {
      throw new SessionBrowserError(413, 'browser_file_too_large', `${file.name} is ${file.size} bytes; a download comes back up to ${BROWSER_DOWNLOAD_MAX_BYTES} bytes. A file that needs no sign-in: fetch it with curl.`);
    }
    return { ...file, bytes: await platinum.readBrowserDownload(browserId, file.name) };
  } catch (error) {
    throw asFilesError(error);
  }
}

// ─── the worker: a browser goes when its session ends or idles ──────────────

export interface SessionBrowserSweepResult {
  alive: number;
  closed: number;
  strays: number;
  /** Agent requests for a person that ended without Done in the panel (timeout, a stopped browser). */
  requestsEnded: number;
  errors: number;
}

/**
 * Leader, every minute (worker/jobs/browser-accounts.ts):
 * 1. Each open session browser: its session's box stopped, archived or gone
 *    → delete it. Platinum paused it (idle: also a browser parked while the
 *    session holds a Browser account), deleted it (its hard stop) or it failed
 *    → close it. Running → a liveness stamp on its compute window.
 * 2. A create nobody finished in 3 minutes → delete what Platinum made, close.
 * 0. An agent's request for a person whose handoff ended (timeout, Done on
 *    Platinum's own page) or whose browser stopped → tell the agent.
 * 3. This environment's Platinum browsers tagged `kortix_purpose=session` and
 *    `kortix.managed=<this deployment>` whose run is closed or missing (a lost
 *    answer, a crash between create and record) → delete.
 */
export async function sweepSessionBrowsers(limit = 100): Promise<SessionBrowserSweepResult> {
  const result: SessionBrowserSweepResult = { alive: 0, closed: 0, strays: 0, requestsEnded: 0, errors: 0 };
  if (!platinum.browsersConfigured()) return result;
  // First, while each browser is still as the agent left it: a request that ended tells its agent.
  try {
    result.requestsEnded = await sweepBrowserRequests();
  } catch (error) {
    result.errors += 1;
    logger.warn('[session-browser] request sweep failed; the next tick retries', { error: String(error).slice(0, 300) });
  }
  const rows = await db
    .select({ run: browserAccountRuns, boxStatus: sessionSandboxes.status })
    .from(browserAccountRuns)
    .leftJoin(sessionSandboxes, eq(sessionSandboxes.sessionId, browserAccountRuns.sessionId))
    .where(and(eq(browserAccountRuns.purpose, 'session'), isNull(browserAccountRuns.closedAt)))
    .orderBy(browserAccountRuns.openedAt)
    .limit(limit);
  const now = Date.now();
  for (const { run, boxStatus } of rows) {
    try {
      if (!run.platinumBrowserId) {
        if (now - run.openedAt.getTime() > PENDING_ABANDON_MS) {
          await closeOwnRun(run, 'create_abandoned', { deleteBrowser: false });
          result.closed += 1;
        }
        continue;
      }
      // A prewarm starts the browser with the prompt, before the session's box row exists or while a stopped box
      // resumes: a run younger than a create's own deadline is not taken for a session that ended.
      if (boxStatus !== 'active' && boxStatus !== 'provisioning' && now - run.openedAt.getTime() > PENDING_ABANDON_MS) {
        await closeOwnRun(run, 'session_ended', { deleteBrowser: true });
        result.closed += 1;
        continue;
      }
      const browser = await platinum.getBrowser(run.platinumBrowserId);
      if (browser && platinum.LIVE_BROWSER_STATUSES.has(browser.status)) {
        await meterBrowserAlive(run.runId);
        result.alive += 1;
        continue;
      }
      await closeOwnRun(run, browser ? `browser_${browser.status}` : 'browser_gone', { deleteBrowser: !!browser && browser.status !== 'deleted' });
      result.closed += 1;
    } catch (error) {
      result.errors += 1;
      logger.warn('[session-browser] sweep step failed; the next tick retries', { runId: run.runId, error: String(error) });
    }
  }
  try {
    // Only this environment's session browsers: deployments share one Platinum key, so
    // "not open in this database" belongs to another environment and is never ours to delete.
    const tagged = (await platinum.listBrowsers({ kortix_purpose: 'session', 'kortix.managed': await sandboxOwnershipMarker() })).filter((b) => b.status !== 'deleted');
    const runIds = tagged.map((b) => b.metadata?.kortix_run).filter((id): id is string => typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id));
    const open = new Set(
      runIds.length === 0
        ? []
        : (
            await db
              .select({ runId: browserAccountRuns.runId })
              .from(browserAccountRuns)
              .where(and(inArray(browserAccountRuns.runId, runIds), isNull(browserAccountRuns.closedAt)))
          ).map((r) => r.runId),
    );
    for (const browser of tagged) {
      const runId = browser.metadata?.kortix_run;
      // A browser younger than a launch may not be recorded yet.
      const age = browser.created_at ? now - Date.parse(browser.created_at) : Infinity;
      if (typeof runId === 'string' && open.has(runId)) continue;
      if (age < PENDING_ABANDON_MS) continue;
      try {
        await platinum.deleteBrowser(browser.id);
        logger.info('[session-browser] stray browser deleted', { browserId: browser.id, runId: typeof runId === 'string' ? runId : null });
        result.strays += 1;
      } catch (error) {
        result.errors += 1;
        logger.warn('[session-browser] stray browser delete failed; the next tick retries', { browserId: browser.id, error: String(error).slice(0, 300) });
      }
    }
  } catch (error) {
    result.errors += 1;
    logger.warn('[session-browser] stray scan failed; the next tick retries', { error: String(error) });
  }
  return result;
}

/** Old pending rows the sweep has not reached: for the invariant monitors. */
export async function countAbandonedSessionBrowserCreates(): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(browserAccountRuns)
    .where(
      and(
        eq(browserAccountRuns.purpose, 'session'),
        isNull(browserAccountRuns.closedAt),
        isNull(browserAccountRuns.platinumBrowserId),
        lt(browserAccountRuns.openedAt, new Date(Date.now() - 2 * PENDING_ABANDON_MS)),
      ),
    );
  return row?.n ?? 0;
}
