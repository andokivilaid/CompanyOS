/**
 * The agent asks for a person (`request_human`): a step only a person can do in
 * the session's browser (a sign-in with a code, a payment confirmation, a
 * CAPTCHA the browser cannot pass).
 *
 *   ask     ./session.ts requestHumanHandoff starts a Platinum handoff on the session's
 *           browser (the agent's input waits) and keeps it here, on the session row
 *           (`browser_request`). The agent ends its turn.
 *   person  the card under the call in the transcript opens the session's Cloud browser
 *           panel with control; Done there ends the handoff (./session.ts releaseSessionBrowser).
 *   resume  whoever sees the request end first takes it ({@link takeBrowserRequest}: one
 *           UPDATE, so one of them) and tells the agent through the session's prompt
 *           queue, as a connector sign-in does (../../notify-session.ts): Done at once,
 *           a timeout or a stopped browser at the next minute's sweep.
 *
 * A Browser account an agent added (`create_account`) resumes its session the same
 * way when the person presses Done on the sign-in (./accounts.ts completeConnect):
 * outcome `signed_in`.
 */
import { projectSessions } from '@kortix/db';
import { mintWireMessageIdAbove as mintWireMessageId } from '@kortix/sdk/wire-message-id';
import { eq, sql } from 'drizzle-orm';
import { logger } from '../../../lib/logger';
import type { SERVER_MANAGED_SESSION_METADATA_KEYS } from '../../../projects/surface';
import { db } from '../../../shared/db';
import { decryptProjectSecret, encryptProjectSecret } from '../../../projects/surface';
import { type AccountGate, type CurrentBrowser, currentBrowser, currentBrowserFor, asSessionBrowserError, SessionBrowserError } from './session-context';
import * as platinum from './platinum';

/** Server-managed: the session routes refuse a client write of it (projects/lib/session-metadata-keys.ts). */
const REQUEST_KEY = 'browser_request' satisfies (typeof SERVER_MANAGED_SESSION_METADATA_KEYS)[number];

/** The agent's open request: the Platinum handoff that holds its input, and why. */
export interface BrowserRequest {
  /** The Platinum handoff id (`hnd_…`). */
  id: string;
  browser_id: string;
  reason: string;
  requested_at: string;
  expires_at: string;
  /** The handoff's own link, sealed with the project's key: the only link that may act during the handoff. Never returned as stored. */
  link?: string;
}

function parseRequest(value: unknown): BrowserRequest | null {
  const r = value as Partial<BrowserRequest> | null;
  if (!r || typeof r !== 'object' || typeof r.id !== 'string' || typeof r.browser_id !== 'string' || typeof r.reason !== 'string') return null;
  return {
    id: r.id,
    browser_id: r.browser_id,
    reason: r.reason,
    requested_at: typeof r.requested_at === 'string' ? r.requested_at : '',
    expires_at: typeof r.expires_at === 'string' ? r.expires_at : '',
    ...(typeof r.link === 'string' && r.link ? { link: r.link } : {}),
  };
}

/** The session's open request, if any. */
export async function readBrowserRequest(sessionId: string): Promise<BrowserRequest | null> {
  const [row] = await db
    .select({ request: sql<unknown>`${projectSessions.metadata}->${REQUEST_KEY}` })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  return parseRequest(row?.request);
}

/** Keep the request on the session row (a newer one replaces an older one). */
export async function saveBrowserRequest(sessionId: string, request: BrowserRequest): Promise<void> {
  await db
    .update(projectSessions)
    .set({ metadata: sql`coalesce(${projectSessions.metadata}, '{}'::jsonb) || jsonb_build_object(${REQUEST_KEY}::text, ${JSON.stringify(request)}::jsonb)` })
    .where(eq(projectSessions.sessionId, sessionId));
}

/** Clear the request `handoffId` names and answer it, or null when another caller took it first (or it was never there). */
export async function takeBrowserRequest(sessionId: string, handoffId: string): Promise<BrowserRequest | null> {
  // The row as it was, locked, so the caller that clears it is the one that reads it.
  const rows = (await db.execute(sql`
    update kortix.project_sessions s
       set metadata = s.metadata - ${REQUEST_KEY}::text
      from (select session_id, metadata->${REQUEST_KEY}::text as request
              from kortix.project_sessions
             where session_id = ${sessionId}
               for update) old
     where s.session_id = old.session_id and old.request->>'id' = ${handoffId}
    returning old.request as request`)) as unknown as Array<{ request: unknown }>;
  return parseRequest(typeof rows[0]?.request === 'string' ? JSON.parse(rows[0].request) : rows[0]?.request);
}

type RequestOutcome = 'done' | 'timeout' | 'browser_stopped' | 'signed_in';

/** What the agent reads when the request ends. */
export function browserRequestEndedPrompt(reason: string, outcome: RequestOutcome): string {
  const what = JSON.stringify(reason);
  if (outcome === 'done') {
    return `The person finished in the browser: ${what}. You have the browser again, on the same tab. Check the page first (agent-browser snapshot -i), then continue the task.`;
  }
  if (outcome === 'signed_in') {
    return `The person signed in to the Browser account ${what}. Open it with kortix connectors call kortix-browser open --account ${what} --secrets-to /tmp/browser.json, then continue the task.`;
  }
  if (outcome === 'timeout') {
    return `Nobody took over the browser for ${what} in time (or it restarted under them), so the request ended and you have the browser again. Check the page (agent-browser snapshot -i). If you have not asked again for this yet, call request_human again with the same reason, so the person gets a fresh card, and tell them in one line that the earlier one expired; if you already asked again once, tell the person what you still need from them and stop.`;
  }
  return `The browser stopped while it waited for the person (${what}). Open the page again (agent-browser open <url>). If you still need the person, call request_human again with the same reason and tell them in one line that the earlier card expired.`;
}

/**
 * Tell the agent its request ended, through the session's prompt queue: a
 * `steer` (a running turn reads it at its next step; a stopped session is woken
 * to deliver it). Once per request: the key is the handoff id. Best effort.
 */
export async function notifyBrowserRequestEnded(input: {
  sessionId: string;
  handoffId: string;
  reason: string;
  outcome: RequestOutcome;
  actorUserId: string | null;
}): Promise<void> {
  try {
    const [session] = await db
      .select({ projectId: projectSessions.projectId, accountId: projectSessions.accountId, metadata: projectSessions.metadata })
      .from(projectSessions)
      .where(eq(projectSessions.sessionId, input.sessionId))
      .limit(1);
    if (!session || typeof (session.metadata as Record<string, unknown> | null)?.deletedAt === 'string') return;
    const { enqueueContinueSessionCommand, drainSessionLifecycleQueue } = await import('../../../projects/surface');
    const text = browserRequestEndedPrompt(input.reason, input.outcome);
    const idempotencyKey = `browser-request:${input.sessionId}:${input.handoffId}`;
    await enqueueContinueSessionCommand({
      source: 'system:browser-request',
      projectId: session.projectId,
      accountId: session.accountId,
      sessionId: input.sessionId,
      actorUserId: input.actorUserId,
      text,
      // Harness context, not the person's words: the transcript shows it as a notice.
      parts: [{ type: 'text', text, synthetic: true }],
      idempotencyKey,
      clientMessageId: `browser-request:${input.handoffId}`,
      wireMessageId: mintWireMessageId({ nowMs: Date.now() }).id,
      remintOnDelivery: true,
      placement: 'composer',
      delivery: 'steer',
    });
    drainSessionLifecycleQueue({ idempotencyKey, burst: false }).catch(() => {});
    logger.info('[session-browser] request ended, session told', { session_id: input.sessionId, outcome: input.outcome });
  } catch (error) {
    logger.warn('[session-browser] could not tell the session its request ended', { session_id: input.sessionId, error: String(error).slice(0, 300) });
  }
}

/** A person's take-control: the agent's input is held this long at most, or until they release it. */
const TAKEOVER_SECONDS = 1_800;
/** Live links for the panel: short, minted per viewer, never stored. */
const LIVE_LINK_SECONDS = 900;

/** The agent's request while its handoff is the browser's active one; an ended or replaced one is no longer open. */
export function openRequest(request: BrowserRequest | null, handoff: platinum.Handoff | null) {
  if (!request || handoff?.status !== 'active' || handoff.id !== request.id) return null;
  return { id: request.id, reason: request.reason, requested_at: request.requested_at, expires_at: request.expires_at };
}

async function requireRunningBrowser(projectId: string, sessionId: string, mayUseAccount: AccountGate): Promise<CurrentBrowser & { browserId: string }> {
  const current = await currentBrowserFor(projectId, sessionId, mayUseAccount);
  if (!current?.browserId) {
    throw new SessionBrowserError(409, 'session_browser_none', 'This session has no Agent browser yet. It starts when the agent first opens a page.');
  }
  return current as CurrentBrowser & { browserId: string };
}

/**
 * A live link for one viewer of the session's browser. `view` to watch;
 * `control` and `drive` act on the page, so the route gives them only to a
 * person who may manage the session. Never stored, never logged.
 */
export async function sessionBrowserLiveLink(input: { projectId: string; sessionId: string; mode: platinum.LiveMode; mayUseAccount: AccountGate }): Promise<platinum.LiveLink> {
  const current = await requireRunningBrowser(input.projectId, input.sessionId, input.mayUseAccount);
  try {
    return await platinum.mintLiveLink(current.browserId, input.mode, LIVE_LINK_SECONDS);
  } catch (error) {
    throw asSessionBrowserError(error);
  }
}

/**
 * A person takes control: a Platinum handoff holds the agent's input (it can
 * still read the page), and the person gets the handoff's own link on the page
 * the agent left. During a handoff only that link takes input; its page says
 * the person has control and offers Done. Ends with {@link releaseSessionBrowser},
 * Done on that page, or after 30 minutes. `handoffId`: only within that request
 * of the agent (its card in the transcript), refused once it no longer waits.
 */
export async function takeOverSessionBrowser(input: { projectId: string; sessionId: string; mayUseAccount: AccountGate; handoffId?: string | null }): Promise<{
  live_url: string;
  expires_at: string;
  handoff_id: string | null;
}> {
  const current = await requireRunningBrowser(input.projectId, input.sessionId, input.mayUseAccount);
  try {
    // The agent asked for a person (request_human): its handoff already holds the agent's input; the person drives within it.
    const [browser, pending] = await Promise.all([platinum.getBrowser(current.browserId), readBrowserRequest(input.sessionId)]);
    const asked = openRequest(pending, browser?.handoff ?? null);
    if (input.handoffId && asked?.id !== input.handoffId) {
      throw new SessionBrowserError(409, 'session_browser_request_ended', 'This step no longer waits for you.');
    }
    // A browser that idle-paused while it waited for the person: its own resume wakes it, and that resume
    // revokes every earlier URL (the request's saved link too), so the person gets a fresh link for the handoff.
    // A resume runs the browser again, so it passes the billing admission on this same read.
    const resumed = await platinum.wakeForUse(current.browserId, browser?.status ?? null, () => requireSessionFunded(input.sessionId));
    if (asked && pending?.link && !resumed) return { live_url: decryptProjectSecret(input.projectId, pending.link), expires_at: asked.expires_at, handoff_id: asked.id };
    if (asked) {
      // A request saved before its link was kept: a drive link that names the handoff.
      const seconds = Math.max(60, Math.floor((Date.parse(asked.expires_at) - Date.now()) / 1000) || TAKEOVER_SECONDS);
      const link = await platinum.mintLiveLink(current.browserId, 'drive', Math.min(seconds, TAKEOVER_SECONDS), { handoffId: asked.id });
      return { live_url: link.url, expires_at: link.expires_at, handoff_id: asked.id };
    }
    const handoff = await platinum.startHandoff(current.browserId, {
      // The handoff's own page shows it to the person who has control, under its "You have control" heading.
      instructions: "The agent's clicks and typing are held until you press Done.",
      timeoutSeconds: TAKEOVER_SECONDS,
      block: 'input',
    });
    return { live_url: handoff.url, expires_at: handoff.expires_at, handoff_id: handoff.handoff_id };
  } catch (error) {
    throw asSessionBrowserError(error);
  }
}

/** The billing admission of the workspace account that owns the session (accounts.ts requireFunded: 402 when it fails). */
async function requireSessionFunded(sessionId: string): Promise<void> {
  const [session] = await db.select({ accountId: projectSessions.accountId }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)).limit(1);
  if (!session) throw new SessionBrowserError(404, 'session_browser_none', 'This session no longer exists.');
  // Loaded on use: accounts.ts tells a waiting session through this file.
  const { requireFunded } = await import('./accounts');
  await requireFunded(session.accountId);
}

/**
 * The person gives control back (Done): the handoff ends and the agent's input flows again. When
 * it was the agent's request, the agent is told at once and resumes on the same tab.
 */
export async function releaseSessionBrowser(input: {
  projectId: string;
  sessionId: string;
  handoffId: string | null;
  mayUseAccount: AccountGate;
  /** The person who pressed Done. */
  userId?: string | null;
}): Promise<{ released: boolean }> {
  const current = await requireRunningBrowser(input.projectId, input.sessionId, input.mayUseAccount);
  try {
    const pending = await readBrowserRequest(input.sessionId);
    await platinum.completeHandoff(current.browserId, { handoffId: input.handoffId, result: 'done' });
    if (pending && pending.browser_id === current.browserId && (input.handoffId === null || input.handoffId === pending.id)) {
      await endBrowserRequest(input.sessionId, pending.id, 'done', input.userId ?? null);
    }
    return { released: true };
  } catch (error) {
    if (error instanceof platinum.BrowserPlatformError && error.code === 'no_active_handoff') {
      // The person pressed Done in the frame (the handoff's own page): the agent's request ends here, at once.
      const pending = await readBrowserRequest(input.sessionId);
      if (pending && input.handoffId !== null && pending.id === input.handoffId) {
        await endBrowserRequest(input.sessionId, pending.id, 'done', input.userId ?? null);
        return { released: true };
      }
      return { released: false };
    }
    throw asSessionBrowserError(error);
  }
}

// ─── the agent asks for a person (request_human) ───────────────────────────

/** The longest the agent's request holds the browser for a person. */
const REQUEST_SECONDS = TAKEOVER_SECONDS;
const REQUEST_REASON_MAX = 200;

export interface BrowserRequestAnswer {
  status: 'waiting';
  request_id: string;
  reason: string;
  expires_at: string;
  browser: 'session' | 'account';
  account: string | null;
}

/**
 * `request_human`: the agent hands the session's browser (its own, or the Browser account's it
 * holds) to a person for one step. A Platinum handoff holds the agent's input until the person
 * presses Done (or 30 minutes); the request is kept on the session (./handoff.ts) and the card
 * under the call in the transcript opens the Cloud browser panel with control. Asking again
 * while the same request waits answers it again; while a person already has control, 409.
 */
export async function requestHumanHandoff(input: { projectId: string; sessionId: string; reason: unknown }): Promise<BrowserRequestAnswer> {
  const reason = typeof input.reason === 'string' ? input.reason.replace(/\s+/g, ' ').trim() : '';
  if (!reason) throw new SessionBrowserError(400, 'request_reason_required', 'Say what the person should do, in one line: {"reason":"Sign in to Example"}.');
  if (reason.length > REQUEST_REASON_MAX) {
    throw new SessionBrowserError(400, 'request_reason_too_long', `Keep the reason to one line (at most ${REQUEST_REASON_MAX} characters).`);
  }
  const current = await currentBrowser(input.projectId, input.sessionId);
  if (!current?.browserId) {
    throw new SessionBrowserError(409, 'session_browser_none', 'This session has no browser open. Open the page first (kortix connectors call kortix-browser open), then ask.');
  }
  const browserId = current.browserId;
  try {
    const [browser, pending] = await Promise.all([platinum.getBrowser(browserId), readBrowserRequest(input.sessionId)]);
    if (!browser || !platinum.LIVE_BROWSER_STATUSES.has(browser.status)) {
      throw new SessionBrowserError(409, 'session_browser_not_running', 'The browser is not running. Open it again, go back to the page, then ask.');
    }
    const answer = (request: BrowserRequest): BrowserRequestAnswer => ({
      status: 'waiting',
      request_id: request.id,
      reason: request.reason,
      expires_at: request.expires_at,
      browser: current.kind,
      account: current.account,
    });
    const asked = openRequest(pending, browser.handoff ?? null);
    if (asked && pending) return answer(pending);
    if (browser.handoff?.status === 'active') {
      throw new SessionBrowserError(409, 'session_browser_takeover_active', 'The person has control of the browser now. Wait until they give it back, then continue.');
    }
    // The handoff's own link is kept sealed: the person's Take control in the panel opens it.
    const started = await platinum.startHandoff(browserId, { instructions: reason, timeoutSeconds: REQUEST_SECONDS, block: 'input' });
    if (!started.handoff_id) throw new SessionBrowserError(502, 'session_browser_platform_error', 'The browser platform started no handoff.');
    const request: BrowserRequest = {
      id: started.handoff_id,
      browser_id: browserId,
      reason,
      requested_at: new Date().toISOString(),
      expires_at: started.expires_at,
      link: encryptProjectSecret(input.projectId, started.url),
    };
    await saveBrowserRequest(input.sessionId, request);
    return answer(request);
  } catch (error) {
    throw asSessionBrowserError(error);
  }
}

/** The request ended: whoever clears it tells the agent, once. */
async function endBrowserRequest(sessionId: string, handoffId: string, outcome: 'done' | 'timeout' | 'browser_stopped', userId: string | null): Promise<void> {
  const taken = await takeBrowserRequest(sessionId, handoffId);
  if (taken) await notifyBrowserRequestEnded({ sessionId, handoffId, reason: taken.reason, outcome, actorUserId: userId });
}

/**
 * Requests whose handoff ended without Done in the panel (its 30 minutes ran out, the person
 * pressed Done on Platinum's own page) or whose browser stopped: tell the agent. Only sessions
 * with an open browser run are read, so the scan stays as small as the open browsers.
 *
 * A session whose own box is no longer running (a person stopped it, or it ended) is told
 * nothing: the request ends silently. A notice would restart the stopped box only to have the
 * agent reopen a browser nobody waits for.
 */
export async function sweepBrowserRequests(): Promise<number> {
  const rows = (await db.execute(sql`
    select s.session_id, s.metadata->'browser_request' as request,
           coalesce(b.status::text in ('active', 'provisioning'), false) as box_live
      from kortix.project_sessions s
      left join kortix.session_sandboxes b on b.session_id = s.session_id
     where s.session_id in (select r.session_id from kortix.browser_account_runs r where r.closed_at is null and r.session_id is not null)
       and s.metadata ? 'browser_request'
     limit 100`)) as unknown as Array<{ session_id: string; request: unknown; box_live: boolean }>;
  let ended = 0;
  for (const row of rows) {
    const request = (typeof row.request === 'string' ? JSON.parse(row.request) : row.request) as Partial<BrowserRequest> | null;
    if (!request || typeof request.id !== 'string' || typeof request.browser_id !== 'string') continue;
    if (!row.box_live) {
      if (await takeBrowserRequest(row.session_id, request.id)) {
        logger.info('[session-browser] request ended with its session, nobody told', { session_id: row.session_id });
        ended += 1;
      }
      continue;
    }
    const browser = await platinum.getBrowser(request.browser_id);
    const live = !!browser && platinum.LIVE_BROWSER_STATUSES.has(browser.status);
    const handoff = browser?.handoff ?? null;
    if (live && handoff?.id === request.id && handoff.status === 'active') continue;
    const outcome = !live ? 'browser_stopped' : handoff?.id === request.id && handoff.status === 'timeout' ? 'timeout' : 'done';
    await endBrowserRequest(row.session_id, request.id, outcome, null);
    ended += 1;
  }
  return ended;
}
