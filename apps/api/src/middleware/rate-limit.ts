import { createHash } from 'node:crypto';
import type { Context, Next } from 'hono';
import { config } from '../config';
import { requestClientIp, requestClientKey } from './client-ip';
import { existsPublicShare } from '../shared/session-public-shares';
import { recordAuditEvent } from '../shared/audit';
import { RATE_LIMIT_EXCEEDED_ACTION } from '../shared/rate-limit-audit';
import { TokenBucketRateLimiter, type RateLimitPolicy, type RateLimitResult } from '../shared/rate-limit';
import { workspaceIdParam } from '../shared/route-params';
import { matchedEndpointRoute } from './endpoint-route';

interface AuditContext {
  accountId?: string | null;
  actorUserId?: string | null;
  resourceType: string;
  resourceId?: string | null;
  action: string;
  metadata?: Record<string, unknown>;
}

function positiveInt(value: unknown, fallback: number) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function setHeaders(c: Context, result: RateLimitResult) {
  c.header('X-RateLimit-Limit', String(result.limit));
  c.header('X-RateLimit-Remaining', String(result.remaining));
  c.header('X-RateLimit-Reset', String(Math.ceil(result.resetMs / 1000)));
  if (!result.allowed && result.retryAfterMs) {
    c.header('Retry-After', String(Math.ceil(result.retryAfterMs / 1000)));
  }
}

async function auditRateLimitHit(c: Context, context: AuditContext, result: RateLimitResult) {
  await recordAuditEvent({
    accountId: context.accountId ?? null,
    actorUserId: context.actorUserId ?? null,
    action: context.action,
    resourceType: context.resourceType,
    resourceId: context.resourceId ?? null,
    ip: requestClientIp(c),
    userAgent: c.req.header('user-agent') || null,
    metadata: {
      ...(context.metadata ?? {}),
      rate_limit: {
        limit: result.limit,
        remaining: result.remaining,
        retry_after_ms: result.retryAfterMs ?? null,
      },
    },
  }).catch((error) => {
    console.error('[rate-limit] Failed to record audit event:', error);
  });
}

async function rateLimitExceededResponse(
  c: Context,
  result: RateLimitResult,
  auditContext: AuditContext,
) {
  await auditRateLimitHit(c, auditContext, result);
  return c.json(
    {
      error: 'rate_limit_exceeded',
      message: 'Rate limit exceeded. Please retry shortly.',
      retry_after_seconds: Math.ceil((result.retryAfterMs ?? result.resetMs) / 1000),
    },
    429,
  );
}

export async function enforceRateLimit(
  c: Context,
  limiter: TokenBucketRateLimiter,
  key: string,
  policy: RateLimitPolicy,
  auditContext: AuditContext,
) {
  const result = limiter.check(key, policy);
  setHeaders(c, result);

  if (result.allowed) return null;

  return rateLimitExceededResponse(c, result, auditContext);
}

// replica-local: every limiter below counts in this process, so the fleet allows
// limit × API replicas. They stop runaways and floods; none meters a quota.
const inviteAcceptLimiter = new TokenBucketRateLimiter('invite_accept');
const sandboxProxyLimiter = new TokenBucketRateLimiter('sandbox_proxy');
const publicResponseLimiter = new TokenBucketRateLimiter('public_response');
const artifactContentLimiter = new TokenBucketRateLimiter('artifact_content');
const demoRequestLimiter = new TokenBucketRateLimiter('demo_request');
const checkEmailLimiter = new TokenBucketRateLimiter('check_email');
const projectWebhookLimiter = new TokenBucketRateLimiter('project_webhook');
const appEventLimiter = new TokenBucketRateLimiter('app_event');
const projectWebhookManifestRefreshLimiter = new TokenBucketRateLimiter(
  'project_webhook_manifest_refresh',
);
const projectWebhookRejectedRunLimiter = new TokenBucketRateLimiter('project_webhook_rejected_run');
const projectSecretWriteLimiter = new TokenBucketRateLimiter('project_secret_write');
const llmGatewayLimiter = new TokenBucketRateLimiter('llm_gateway');
const feedbackLimiter = new TokenBucketRateLimiter('feedback');
const dictationLimiter = new TokenBucketRateLimiter('dictation');
const setupEventLimiter = new TokenBucketRateLimiter('setup_event');
const deviceTokenReleaseLimiter = new TokenBucketRateLimiter('device_token_release');

/**
 * Per-session ceiling on the stored-log reads (`GET …/log`,
 * `GET …/snapshot` and its `/open-bundle` alias, `KORTIX_SESSION_LOG_READS_PER_MIN`,
 * 300). INCIDENT 2026-11-10 23:38 UTC (KRTX-4696): one CLI client polled the stored
 * log of ONE session in waves that peaked near 24 requests/s for minutes (about 50k
 * requests against the one session in an evening). Every poll pays the full
 * session-read gate plus the page read and a multi-100 kB serialize+gzip, so the
 * route's p50 hit 1.25 s (p95 2.6 s) and the API-wide p95 rose with it.
 *
 * The bucket is keyed on (caller, session): a caller can only spend their own
 * bucket, never another caller's or another session's (the caller part is the
 * authenticated user id, else the client key). The guard runs in front of the
 * session-read gate, so a hot poller costs one in-memory check per poll; 300/min
 * per caller per session keeps every real watcher unthrottled (the CLI wait loop
 * polls at 60/min per waiter, the web sync on events). Replica-local, like every
 * limiter here.
 */
const sessionLogReadLimiter = new TokenBucketRateLimiter('session_log_read');

/**
 * The stored-log read denial for one GET (null = allowed). The handler answers it
 * with `c.json(denied.body, 429, { 'Retry-After': denied.retryAfter })` — header
 * inline, never `c.header(...)` first (KRTX-2737); the body fits the ErrorEnvelope
 * the routes declare for 429, and the SDK's log sync backs off on `Retry-After`.
 */
export interface StoredLogReadDenial {
  body: { error: string; message: string; retry_after_seconds: number };
  retryAfter: string;
}

export function storedLogReadDenial(c: Context, sessionId: string): StoredLogReadDenial | null {
  const userId = c.get('userId');
  const caller = typeof userId === 'string' && userId ? userId : requestClientKey(c);
  const result = sessionLogReadLimiter.check(`${caller}:${sessionId}`, {
    limit: positiveInt(config.KORTIX_SESSION_LOG_READS_PER_MIN, 300),
    windowMs: 60_000,
  });
  if (result.allowed) return null;
  const retryAfterSeconds = Math.ceil((result.retryAfterMs ?? result.resetMs) / 1000);
  return {
    body: {
      error: 'rate_limit_exceeded',
      message: 'This session is being read faster than the stored-log read limit. Slow the polling or honor Retry-After.',
      retry_after_seconds: retryAfterSeconds,
    },
    retryAfter: String(retryAfterSeconds),
  };
}

const usageRollupLimiter = new TokenBucketRateLimiter('usage_rollup');
/** Concurrent rollups one caller may hold; the DB pool is 6 connections (DEFAULT_DB_POOL_MAX). */
const USAGE_ROLLUPS_IN_FLIGHT_PER_CALLER = 2;
// replica-local: the pool this guards is per replica too, so each replica counts its own in-flight rollups.
const usageRollupInFlight = new Map<string, number>();

/**
 * Per-caller ceiling on the cost reads (`GET /v1/usage`, `/session-costs`,
 * `/session-costs/{sessionId}`, `/cost-by-project`, `/cost-summary`; `KORTIX_USAGE_ROLLUPS_PER_MIN`, 60 per
 * route). INCIDENT 2026-11-13 22:09 UTC (KRTX-4895): one CLI client sent
 * ~500–800 req/min for four minutes, 368 of them `GET /v1/usage/session-costs`.
 * Each rollup is a heavy aggregation that holds a DB pool connection until the
 * 25 s request deadline, so ~140 concurrent callers drained the pool; every other
 * route (about 40, `GET /v1/notifications` among them) then waited in the auth
 * lookup for a connection and answered 503 at 25 s (348 5xx of 4955 requests in
 * one 5-min bucket). The bucket is keyed on (caller, route): a caller only spends
 * their own budget. 60/min per route keeps every real dashboard, export and CLI
 * report unthrottled. Replica-local, like every limiter here. Runs after auth, so
 * the caller is the authenticated user id (else the client key); the 429 carries
 * `Retry-After` and writes no audit row (a flood must not become an audit flood).
 */
export function createUsageRollupRateLimitMiddleware() {
  const deny = (c: Context, retryAfterSeconds: number) =>
    c.json(
      {
        error: 'rate_limit_exceeded',
        message: 'Cost rollups are being requested faster than the limit. Slow the polling or honor Retry-After.',
        retry_after_seconds: retryAfterSeconds,
      },
      429,
      { 'Retry-After': String(retryAfterSeconds) },
    );
  return async (c: Context, next: Next) => {
    const userId = c.get('userId');
    const caller = typeof userId === 'string' && userId ? userId : requestClientKey(c);
    // The bucket bounds requests per minute, not connections held: it starts full,
    // so 60 simultaneous rollups would still park the whole pool until the 25 s
    // deadline. Cap what one caller may have in flight across every rollup route.
    const inFlight = usageRollupInFlight.get(caller) ?? 0;
    if (inFlight >= USAGE_ROLLUPS_IN_FLIGHT_PER_CALLER) return deny(c, 1);
    // Keyed on the route pattern: every `/session-costs/{sessionId}` read spends one bucket.
    const result = usageRollupLimiter.check(`${caller}:${c.req.routePath}`, {
      limit: positiveInt(config.KORTIX_USAGE_ROLLUPS_PER_MIN, 60),
      windowMs: 60_000,
    });
    if (!result.allowed) return deny(c, Math.ceil((result.retryAfterMs ?? result.resetMs) / 1000));
    usageRollupInFlight.set(caller, inFlight + 1);
    try {
      return await next();
    } finally {
      const left = (usageRollupInFlight.get(caller) ?? 1) - 1;
      if (left <= 0) usageRollupInFlight.delete(caller);
      else usageRollupInFlight.set(caller, left);
    }
  };
}

/**
 * Per-project budget on secret WRITES (POST/PUT/PATCH/DELETE under
 * /:projectId/secrets*). Reads pass untouched.
 *
 * INCIDENT 2026-08-21: agents in two projects used secrets as a config store
 * and wrote them in loops (one made 1,017 writes in a morning). Every write
 * fans an env push to every active sandbox in the project, so the loops became
 * a provider-API storm that got the whole Daytona org rate-limited — failing
 * session creates and wakes for every other customer. No human workflow writes
 * secrets 100 times in an hour; an agent loop does.
 *
 * In-process buckets, so the effective ceiling is limit × API replicas when a
 * loop happens to spread across pods. That is accepted: the goal is stopping
 * hundreds-per-hour runaways, not metering exact quotas.
 */
export function createProjectSecretWriteRateLimitMiddleware() {
  return async (c: Context, next: Next) => {
    const method = c.req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next();
    // These POSTs transport an upstream request; they do not manage secrets.
    // Match the registered endpoint, not a suffix supplied by the caller.
    if (method === 'POST') {
      const route = matchedEndpointRoute(c);
      if (route?.endsWith('/secrets/:identifier/broker') || route?.endsWith('/secrets/:identifier/relay')) {
        return next();
      }
    }
    const projectId = workspaceIdParam(c) || 'unknown';
    const result = projectSecretWriteLimiter.check(projectId, {
      limit: config.KORTIX_PROJECT_SECRET_WRITES_PER_HOUR,
      windowMs: 60 * 60_000,
    });
    setHeaders(c, result);
    if (!result.allowed) {
      return c.json(
        {
          error: 'rate_limit_exceeded',
          message:
            'This project has hit its secret-write limit. Secrets are for credentials, not fast-changing state — store loop data elsewhere, or retry later.',
          code: 'project_secret_write_limit',
          retry_after_seconds: Math.ceil((result.retryAfterMs ?? result.resetMs) / 1000),
        },
        429,
      );
    }
    await next();
  };
}

function createAuditedRateLimitMiddleware(
  limiter: TokenBucketRateLimiter,
  select: (c: Context) => { key: string; policy: RateLimitPolicy; auditContext: AuditContext },
) {
  return async (c: Context, next: Next) => {
    const { key, policy, auditContext } = select(c);
    const denied = await enforceRateLimit(c, limiter, key, policy, auditContext);
    if (denied) return denied;
    await next();
  };
}

export function createInviteAcceptRateLimitMiddleware() {
  return createAuditedRateLimitMiddleware(inviteAcceptLimiter, (c) => {
    const inviteId = c.req.param('inviteId') || null;
    return {
      key: requestClientKey(c),
      policy: {
        limit: positiveInt((config as any).KORTIX_INVITE_ACCEPT_REQS_PER_MIN, 20),
        windowMs: 60_000,
      },
      auditContext: {
        action: RATE_LIMIT_EXCEEDED_ACTION,
        resourceType: 'account_invite',
        resourceId: inviteId,
        metadata: { limiter: 'invite_accept' },
      },
    };
  });
}

export function createSandboxProxyRateLimitMiddleware() {
  return createAuditedRateLimitMiddleware(sandboxProxyLimiter, (c) => {
    const sandboxId = c.req.param('sandboxId') || 'unknown';
    return {
      key: sandboxId,
      policy: {
        limit: positiveInt((config as any).KORTIX_PROXY_REQS_PER_MIN, 600),
        windowMs: 60_000,
      },
      auditContext: {
        actorUserId: ((c as any).get('userId') as string | undefined) ?? null,
        action: RATE_LIMIT_EXCEEDED_ACTION,
        resourceType: 'sandbox_proxy',
        resourceId: sandboxId,
        metadata: { limiter: 'sandbox_proxy' },
      },
    };
  });
}

/** A 429 with `Retry-After`, and no audit row: a flood must not become a DB-write amplifier. */
function quietRateLimited(c: Context, result: RateLimitResult): Response {
  setHeaders(c, result);
  return c.json(
    {
      error: 'rate_limit_exceeded',
      message: 'Rate limit exceeded. Please retry shortly.',
      retry_after_seconds: Math.ceil((result.retryAfterMs ?? result.resetMs) / 1000),
    },
    429,
  );
}

/**
 * Guards the anonymous `GET /v1/public/responses/:token` with one bucket per
 * share (`KORTIX_PUBLIC_RESPONSE_REQS_PER_MIN`, 3000), shared by every visitor
 * of the link (the web page reads with no-store, so every view arrives), so it
 * is a flood cap sized for a popular link.
 *
 * The bucket key must name a share the caller cannot invent (KRTX-4105). It
 * is the SHARE ID of a row that exists (`existsPublicShare`), never the token's
 * shape: a shape-valid token of an invented share would key a fresh bucket on
 * a pass that writes nothing, so a flood of them never met a cap in front of
 * the database. The store is an LRU cache of verified token hashes, so a
 * rotating flood adds one keyed query and no bucket. Anything else — a garbage
 * token, a flood of unique ones, a store error — falls back to the client IP
 * bucket. No audit row (a flood must not become a DB-write amplifier), and the
 * token or share id is never logged: the token is the share id, a bearer
 * secret.
 */
export function createPublicResponseRateLimitMiddleware(
  resolveShareId: (token: string) => Promise<string | null> = existsPublicShare,
) {
  return async (c: Context, next: Next) => {
    const token = c.req.param('token') ?? '';
    const shareKey = (await resolveShareId(token).catch(() => null)) ?? `ip:${requestClientKey(c)}`;
    const share = publicResponseLimiter.check(shareKey, {
      limit: positiveInt(config.KORTIX_PUBLIC_RESPONSE_REQS_PER_MIN, 3000),
      windowMs: 60_000,
    });
    if (!share.allowed) return quietRateLimited(c, share);
    setHeaders(c, share);
    await next();
  };
}

/**
 * The artifact content server (`/v1/artifacts/*`): one bucket per artifact,
 * shared by every viewer, plus a backstop bucket per client. The key must name
 * an identity the caller cannot invent (a verified token's artifact, a UUID):
 * a raw path segment would give every request a fresh bucket. `keyOf` answers
 * null otherwise, and the client address takes over.
 */
export function createArtifactContentRateLimitMiddleware(keyOf: (c: Context) => string | null) {
  return async (c: Context, next: Next) => {
    const client = artifactContentLimiter.check(`client:${requestClientKey(c)}`, { limit: 3000, windowMs: 60_000 });
    if (!client.allowed) return quietRateLimited(c, client);
    const result = artifactContentLimiter.check(keyOf(c) ?? `ip:${requestClientKey(c)}`, { limit: 3000, windowMs: 60_000 });
    if (!result.allowed) return quietRateLimited(c, result);
    setHeaders(c, result);
    await next();
  };
}

/**
 * Guards the authenticated `POST /v1/feedback` endpoint. Keyed on the caller's
 * user id — every credential type resolves one, and auth runs first on the
 * mounted app — so one identity cannot fill the triage surface.
 */
export function createFeedbackRateLimitMiddleware() {
  return createAuditedRateLimitMiddleware(feedbackLimiter, (c) => {
    const userId = c.get('userId') as string | undefined;
    const key = userId ? `user:${userId}` : `ip:${requestClientKey(c)}`;
    return {
      key,
      policy: {
        limit: positiveInt(config.KORTIX_FEEDBACK_REQS_PER_MIN, 10),
        windowMs: 60_000,
      },
      auditContext: {
        action: RATE_LIMIT_EXCEEDED_ACTION,
        resourceType: 'feedback',
        resourceId: userId ?? null,
        metadata: { limiter: 'feedback' },
      },
    };
  });
}

/**
 * Guards `POST /v1/projects/:id/dictation`, keyed on the caller's user id. A
 * person dictates a few times a minute at most; 20 stops a loop from turning
 * the route into a free-running transcription API. Reads pass through.
 */
export function createDictationRateLimitMiddleware() {
  const guard = createAuditedRateLimitMiddleware(dictationLimiter, (c) => {
    const userId = c.get('userId') as string | undefined;
    const key = userId ? `user:${userId}` : `ip:${requestClientKey(c)}`;
    return {
      key,
      policy: {
        limit: positiveInt(config.KORTIX_DICTATION_REQS_PER_MIN, 20),
        windowMs: 60_000,
      },
      auditContext: {
        action: RATE_LIMIT_EXCEEDED_ACTION,
        resourceType: 'dictation',
        resourceId: userId ?? null,
        metadata: { limiter: 'dictation' },
      },
    };
  });
  return async (c: Context, next: Next) => (c.req.method === 'POST' ? guard(c, next) : next());
}

/**
 * Guards `POST /v1/cli/setup-events`, keyed on the caller's user id like
 * feedback. A guided setup sends about ten events in an hour; 20 a minute stops
 * a loop from spending the PostHog plan's monthly event limit.
 */
export function createSetupEventRateLimitMiddleware() {
  return createAuditedRateLimitMiddleware(setupEventLimiter, (c) => {
    const userId = c.get('userId') as string | undefined;
    return {
      key: userId ? `user:${userId}` : `ip:${requestClientKey(c)}`,
      policy: { limit: 20, windowMs: 60_000 },
      auditContext: {
        action: RATE_LIMIT_EXCEEDED_ACTION,
        resourceType: 'setup_event',
        resourceId: userId ?? null,
        metadata: { limiter: 'setup_event' },
      },
    };
  });
}

/**
 * Guards the public, unauthenticated `POST /v1/system/demo-request` lead-capture
 * endpoint. No identity to key on (anyone on the marketing site can submit), so
 * it's keyed on client IP — deliberately tight, since every allowed request
 * fires an internal notification email.
 */
export function createDemoRequestRateLimitMiddleware() {
  return createAuditedRateLimitMiddleware(demoRequestLimiter, (c) => {
    return {
      key: requestClientKey(c),
      policy: {
        limit: positiveInt((config as any).KORTIX_DEMO_REQUEST_REQS_PER_MIN, 10),
        windowMs: 60_000,
      },
      auditContext: {
        action: RATE_LIMIT_EXCEEDED_ACTION,
        resourceType: 'demo_request',
        resourceId: null,
        metadata: { limiter: 'demo_request' },
      },
    };
  });
}

/**
 * Guards the public, unauthenticated `POST /v1/access/check-email` endpoint.
 * Its response drives the unified auth flow (sign-in vs registration), which
 * makes it an account-existence oracle by construction — the limiter is what
 * keeps it useless for bulk enumeration. Keyed on client IP through the
 * trusted-proxy rule (shared/client-ip.ts), so a caller cannot choose its own
 * bucket with a forged `x-forwarded-for`. A call relayed by the web server
 * action is keyed on the web server's address; that action treats a 429 as
 * `unknown` and continues through the adaptive flow.
 */
export function createCheckEmailRateLimitMiddleware() {
  return createAuditedRateLimitMiddleware(checkEmailLimiter, (c) => {
    return {
      key: requestClientKey(c),
      policy: {
        limit: positiveInt((config as any).KORTIX_CHECK_EMAIL_REQS_PER_MIN, 60),
        windowMs: 60_000,
      },
      auditContext: {
        action: RATE_LIMIT_EXCEEDED_ACTION,
        resourceType: 'access_check_email',
        resourceId: null,
        metadata: { limiter: 'check_email' },
      },
    };
  });
}

/**
 * Guards public project webhooks before the handler loads Git-backed trigger
 * configuration. The rejection path does not write an audit row. An attacker
 * must not convert a request flood into a database-write flood.
 */
export function createProjectWebhookRateLimitMiddleware() {
  return async (c: Context, next: Next) => {
    const projectId = workspaceIdParam(c) || 'unknown';
    const result = projectWebhookLimiter.check(`${projectId}:${requestClientKey(c)}`, {
      limit: positiveInt((config as any).KORTIX_PROJECT_WEBHOOK_REQS_PER_MIN, 120),
      windowMs: 60_000,
    });
    setHeaders(c, result);
    if (!result.allowed) {
      return c.json(
        {
          error: 'rate_limit_exceeded',
          message: 'Rate limit exceeded. Please retry shortly.',
          retry_after_seconds: Math.ceil((result.retryAfterMs ?? result.resetMs) / 1000),
        },
        429,
      );
    }
    await next();
  };
}

/**
 * The per-App request limit on the routes an App calls with its own token
 * (`POST …/apps/:appId/events`, `POST …/runs`, `DELETE …/runs/:runId`).
 * An App in a tight loop would otherwise write up to 50 event-log rows per
 * request without bound. Call it AFTER the token is verified: a limiter in
 * front of auth would let anyone who knows an App id spend its budget and
 * block its real events. Sets the rate headers; returns the wait when the App is over.
 */
export function appEventRateLimited(c: Context, projectId: string, appId: string): { retryAfterSeconds: number } | null {
  const result = appEventLimiter.check(`${projectId}:${appId}`, {
    limit: positiveInt((config as any).KORTIX_APP_EVENT_REQS_PER_MIN, 120),
    windowMs: 60_000,
  });
  setHeaders(c, result);
  return result.allowed ? null : { retryAfterSeconds: Math.ceil((result.retryAfterMs ?? result.resetMs) / 1000) };
}

/**
 * Guards the public `POST /v1/notifications/device-token/release`. Keyed on
 * client IP; a signed-out app calls it once per sign-out. The rejection path
 * writes no audit row, so a flood cannot become a database-write flood.
 */
export function createDeviceTokenReleaseRateLimitMiddleware() {
  return async (c: Context, next: Next) => {
    const result = deviceTokenReleaseLimiter.check(requestClientKey(c), { limit: 30, windowMs: 60_000 });
    setHeaders(c, result);
    if (!result.allowed) {
      return c.json(
        {
          error: 'rate_limit_exceeded',
          message: 'Rate limit exceeded. Please retry shortly.',
          retry_after_seconds: Math.ceil((result.retryAfterMs ?? result.resetMs) / 1000),
        },
        429,
      );
    }
    await next();
  };
}

/**
 * Bound forced Git mirror refreshes by project, independent of source IP.
 * Each API replica owns a local mirror, so each replica needs its own budget.
 */
/**
 * A webhook delivery rejected before authentication is stored as a run, so
 * the owner can see it and replay it. Anyone holding the URL can send them,
 * so at most one is recorded per trigger and reason per 10 s per replica: a
 * request flood never becomes a database-write flood. The reason is part of
 * the key (a closed set of about ten codes), so a bad signature does not hide
 * the expired timestamp sent a second later. Over budget, the route still
 * answers 401; it only skips the write.
 */
export function consumeProjectWebhookRejectedRunBudget(projectId: string, slug: string, reason: string): boolean {
  return projectWebhookRejectedRunLimiter.check(`${projectId}:${slug}:${reason}`, {
    limit: 1,
    windowMs: 10_000,
  }).allowed;
}

export function consumeProjectWebhookManifestRefreshBudget(projectId: string): boolean {
  return projectWebhookManifestRefreshLimiter.check(projectId, {
    limit: 1,
    windowMs: 30_000,
  }).allowed;
}

/**
 * Per-principal budget on the LLM gateway mount (`/v1/llm/*` and its
 * `/v1/llm-gateway/*` alias), the reverse proxy to the standalone gateway.
 * The standalone gateway meters spend and sheds on memory pressure, but
 * nothing throttles a principal at this boundary. This is defence-in-depth,
 * not a quota: in-limit traffic keeps its exact behavior plus the standard
 * `X-RateLimit-*` headers.
 *
 * Key: the presented credential, hashed so no raw secret is retained in the
 * bucket Map. One gateway key or PAT belongs to exactly one account/project,
 * so the credential is the principal — and this avoids a per-request identity
 * database read on the inference hot path. A request without a bearer falls
 * back to the client address, so omitting the header cannot escape the limit.
 *
 * The proxy answers with a raw `Response` that replaces Hono's prepared one,
 * so headers set before `next()` would be dropped. They are applied again
 * after `next()`, when `c` points at the final response.
 */
export function createLlmGatewayRateLimitMiddleware() {
  return async (c: Context, next: Next) => {
    const bearer = /^Bearer\s+(\S+)$/i.exec((c.req.header('authorization') ?? '').trim());
    const token = bearer?.[1];
    const key = token
      ? `tok:${createHash('sha256').update(token).digest('hex')}`
      : `ip:${requestClientKey(c)}`;
    const result = llmGatewayLimiter.check(key, {
      limit: positiveInt((config as any).KORTIX_LLM_GATEWAY_REQS_PER_MIN, 600),
      windowMs: 60_000,
    });
    if (!result.allowed) {
      setHeaders(c, result);
      return rateLimitExceededResponse(c, result, {
        action: RATE_LIMIT_EXCEEDED_ACTION,
        resourceType: 'llm_gateway',
        resourceId: null,
        metadata: { limiter: 'llm_gateway' },
      });
    }
    await next();
    setHeaders(c, result);
  };
}

export function resetRateLimiters() {
  inviteAcceptLimiter.reset();
  sandboxProxyLimiter.reset();
  publicResponseLimiter.reset();
  artifactContentLimiter.reset();
  demoRequestLimiter.reset();
  checkEmailLimiter.reset();
  projectWebhookLimiter.reset();
  appEventLimiter.reset();
  projectWebhookManifestRefreshLimiter.reset();
  projectWebhookRejectedRunLimiter.reset();
  projectSecretWriteLimiter.reset();
  llmGatewayLimiter.reset();
  feedbackLimiter.reset();
  dictationLimiter.reset();
  deviceTokenReleaseLimiter.reset();
}
