import { agentConnectorAccess, browserAccountRuns, browserAccounts, connectorConnections, connectors, projectSessions } from '@kortix/db';
import { and, desc, eq, gt, inArray, isNotNull, isNull } from 'drizzle-orm';
import * as platinum from './platinum';
import { db } from '../../../shared/db';

/** A refusal the plugin, the CLI or a person can act on. */
export class SessionBrowserError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'SessionBrowserError';
  }
}

type RunRow = typeof browserAccountRuns.$inferSelect;

/** The session's open own-browser run (purpose `session`), if any. */
export async function openOwnRun(sessionId: string): Promise<RunRow | null> {
  const [row] = await db
    .select()
    .from(browserAccountRuns)
    .where(and(eq(browserAccountRuns.sessionId, sessionId), eq(browserAccountRuns.purpose, 'session'), isNull(browserAccountRuns.closedAt)))
    .limit(1);
  return row ?? null;
}

export async function openRunOfBrowser(browserAccountId: string): Promise<string | null> {
  const [run] = await db
    .select({ runId: browserAccountRuns.runId })
    .from(browserAccountRuns)
    .where(and(eq(browserAccountRuns.browserAccountId, browserAccountId), isNull(browserAccountRuns.closedAt)))
    .orderBy(desc(browserAccountRuns.openedAt))
    .limit(1);
  return run?.runId ?? null;
}

export interface CurrentBrowser {
  kind: 'session' | 'account';
  browserId: string | null;
  runId: string | null;
  account: string | null;
  /** The Browser account's connection, when the session browses in one. */
  connectionId: string | null;
  /** When the session's own browser's run began; null for an account's browser. */
  openedAt: Date | null;
}

/**
 * Whether the person asking may use a Browser account (the Browser account
 * routes' rule: a member's account is its owner's alone, a workspace account
 * its audience's). A session's browser that IS an account's browser is shown,
 * linked or handed over only to a person who passes it; reading the session is
 * not enough.
 */
export type AccountGate = (connectionId: string) => Promise<boolean>;

export async function currentBrowserFor(projectId: string, sessionId: string, mayUseAccount: AccountGate): Promise<CurrentBrowser | null> {
  const current = await currentBrowser(projectId, sessionId);
  if (current?.kind === 'account' && !(current.connectionId && (await mayUseAccount(current.connectionId)))) return null;
  return current;
}

export async function currentBrowser(projectId: string, sessionId: string): Promise<CurrentBrowser | null> {
  const now = new Date();
  const [held] = await db
    .select({
      browserAccountId: browserAccounts.browserAccountId,
      platinumBrowserId: browserAccounts.platinumBrowserId,
      label: connectorConnections.label,
      connectionId: browserAccounts.connectionId,
    })
    .from(browserAccounts)
    .innerJoin(connectorConnections, eq(connectorConnections.connectionId, browserAccounts.connectionId))
    .where(
      and(
        eq(browserAccounts.projectId, projectId),
        eq(browserAccounts.leaseHolder, `session:${sessionId}`),
        eq(browserAccounts.leaseKind, 'agent'),
        gt(browserAccounts.leaseExpiresAt, now),
        isNotNull(browserAccounts.platinumBrowserId),
      ),
    )
    .limit(1);
  // An agent given Browser accounts (`agent_connector_access`) browses only in
  // those: a lease on an account taken away from it is not the session's browser.
  if (held && (!held.connectionId || (await sessionAgentMayUseAccount(projectId, sessionId, held.connectionId)))) {
    return {
      kind: 'account',
      browserId: held.platinumBrowserId,
      runId: await openRunOfBrowser(held.browserAccountId),
      account: held.label,
      connectionId: held.connectionId,
      openedAt: null,
    };
  }
  const run = await openOwnRun(sessionId);
  if (run) return { kind: 'session', browserId: run.platinumBrowserId, runId: run.runId, account: null, connectionId: null, openedAt: run.openedAt };
  return null;
}

/**
 * Whether the session's agent may use the Browser account `connectionId`: no
 * access rows on the Browser connector keeps the kortix.yaml grant; with rows,
 * only an account among them.
 */
async function sessionAgentMayUseAccount(projectId: string, sessionId: string, connectionId: string): Promise<boolean> {
  const [session] = await db
    .select({ agentName: projectSessions.agentName })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, projectId)))
    .limit(1);
  if (!session) return false;
  // The agent the runtime runs: no name or `default` is the workspace's default
  // agent, `meta` is My Kortix. One it cannot name keeps no account.
  const agentName = await runtimeAgentName(projectId, session.agentName);
  if (!agentName) return false;
  const rows = await db
    .select({ connectionId: agentConnectorAccess.connectionId })
    .from(agentConnectorAccess)
    .innerJoin(connectors, eq(connectors.connectorId, agentConnectorAccess.connectorId))
    .where(and(eq(agentConnectorAccess.projectId, projectId), eq(agentConnectorAccess.agentName, agentName), inArray(connectors.slug, ['kortix-browser', 'kortix_browser'])));
  return rows.length === 0 || rows.some((row) => row.connectionId === connectionId);
}

async function runtimeAgentName(projectId: string, stored: string | null): Promise<string | null> {
  const [{ canonicalAgentName }, { loadProjectRow, resolveHandlerAgent }] = await Promise.all([import('@kortix/shared'), import('../../../projects/surface')]);
  const named = canonicalAgentName(stored?.trim() || 'default');
  if (named !== 'default') return named;
  const row = await loadProjectRow(projectId);
  return row ? ((await resolveHandlerAgent(row as never, 'default').catch(() => null)) ?? null) : null;
}

export function asSessionBrowserError(error: unknown): Error {
  if (error instanceof SessionBrowserError) return error;
  if (error instanceof platinum.BrowserPlatformError) {
    if (error.code === 'browser_not_running' || error.code === 'browser_not_ready') {
      return new SessionBrowserError(409, 'session_browser_not_running', 'The Agent browser is not running right now. It starts again when the agent opens a page.');
    }
    if (error.code === 'handoff_active') return new SessionBrowserError(409, 'session_browser_takeover_active', 'Someone already has control of this browser.');
    return new SessionBrowserError(502, 'session_browser_platform_error', `The browser platform failed: ${error.message}`);
  }
  return error instanceof Error ? error : new Error(String(error));
}
