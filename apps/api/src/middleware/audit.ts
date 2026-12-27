// The request audit as Hono middleware: it reads what only Hono knows (the
// matched route, the handler's status, the auth middleware's identity) and hands
// it to the inbound audit scope. Rows are built and written in `shared/audit.ts`.
import type { Context, Next } from 'hono';
import { matchedAuditRoute } from './endpoint-route';
import { getRequestContext, runWithContext } from '../lib/request-context';
import type { AppEnv } from '../types';
import { emitInboundAuditRow } from '../shared/audit';
import { credentialFromContext } from '../shared/audit-credential';
import { type HonoIdentitySnapshot, attachInboundAuditScope, isUnauditedInbound } from '../shared/audit-scope';
import { isUuid } from '../shared/validate';

type AuditContext = Context<AppEnv>;

function inferAccountId(c: AuditContext): string | null {
  const parts = c.req.path.split('/').filter(Boolean);
  const accountPathCandidate = parts[0] === 'v1' && parts[1] === 'accounts' ? parts[2] : null;
  const accountPathId = isUuid(accountPathCandidate) ? accountPathCandidate : null;
  return (
    c.get('accountId') ||
    getRequestContext()?.accountId ||
    c.req.query('account_id') ||
    c.req.query('accountId') ||
    // An account-key route resolved its path id (a workspace id or an account
    // key) to the account key; on `/v1/accounts/<account>` it equals the path.
    c.get('workspaceAccountId') ||
    accountPathId ||
    null
  );
}

/**
 * What the Hono auth middleware put on the context, captured once after the
 * handler ran. The rules below turn it into actor fields; they are the rules
 * the request audit has always applied.
 */
function honoIdentitySnapshot(c: AuditContext): HonoIdentitySnapshot {
  const request = getRequestContext();
  const get = (key: string): unknown => (c as unknown as { get(key: string): unknown }).get(key);
  return {
    tokenUserId: c.get('userId') ?? request?.userId ?? null,
    accountId: inferAccountId(c),
    authType: c.get('authType'),
    apiKeyType: c.get('apiKeyType'),
    sessionIdVar: c.get('sessionId') ?? null,
    hasAgentGrant: c.get('agentGrant') != null,
    actor: get('actor'),
    credential: credentialFromContext(get),
    onBehalfOfUserIdVar: get('onBehalfOfUserId') as string | null | undefined,
    path: c.req.path,
  };
}

function errorStatus(error: unknown): number {
  if (
    error &&
    typeof error === 'object' &&
    typeof (error as { status?: unknown }).status === 'number'
  ) {
    return (error as { status: number }).status;
  }
  return 500;
}

/**
 * The request audit for the Hono app.
 *
 * Mounted on `*`. When `Bun.serve.fetch` already opened the request's scope
 * (production), this stamps what only Hono knows — the matched route
 * template, the handler's status, the auth middleware's identity — and leaves
 * the write to the edge. When nothing opened a scope (a test driving the app
 * directly), it opens one and writes the row itself.
 *
 * Either way every request gets exactly one row. There is no identity gate:
 * a request nobody authenticated is written as `anonymous`.
 */
export async function auditApiRequest(c: AuditContext, next: Next): Promise<void> {
  if (isUnauditedInbound(c.req.method, c.req.path)) {
    await next();
    return;
  }
  if (!getRequestContext()) {
    // A bare Hono app has no request context. Open one, so an authenticator's
    // binding has a scope to land in. Run the body directly — never recurse
    // into this check, which a mocked request context could fail forever.
    await runWithContext(
      c.req.method,
      c.req.path,
      () => auditRequestInScope(c, next),
      c.req.header('traceparent'),
    );
    return;
  }
  await auditRequestInScope(c, next);
}

async function auditRequestInScope(c: AuditContext, next: Next): Promise<void> {
  let url: URL | null = null;
  try {
    url = new URL(c.req.url);
  } catch {
    url = null;
  }
  const scope = attachInboundAuditScope({
    owner: 'hono',
    method: c.req.method,
    headers: c.req.raw.headers,
    url,
  });

  // The router matched every route before the first middleware ran, so the endpoint is known here. Name it now:
  // the pool-holder log (shared/db-holders.ts) reads it while the handler runs.
  if (scope.entrypoint === 'http') scope.route = matchedAuditRoute(c);

  let thrown: unknown;
  try {
    await next();
  } catch (error) {
    thrown = error;
    throw error;
  } finally {
    if (scope.entrypoint === 'http') scope.route = matchedAuditRoute(c);
    scope.status = thrown ? errorStatus(thrown) : c.res.status;
    scope.hono = honoIdentitySnapshot(c);
    if (scope.owner === 'hono') await emitInboundAuditRow(scope, scope.status);
  }
}
