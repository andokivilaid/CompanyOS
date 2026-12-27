/**
 * A new API task reports ready only after its database pool opened and one
 * logged-in read went through.
 *
 * `/health/ready` answered 200 on any task that finished booting. Dev, 2026-12-07
 * 03:11–03:24Z: two of the five tasks one deploy started answered EVERY logged-in
 * read with 500 (and some token checks with 401 `Validation error`) from their
 * first request, for more than ten minutes, while their readiness said 200, so
 * the load balancer kept sending them a share of all traffic. Their server
 * timing put the failure at the first permission read after a token check; the
 * other tasks answered the same requests. At 03:36Z three of six tasks failed
 * every logged-in request (500, or 401 from the token lookup), all of them
 * started after the others; the three older tasks answered all of theirs. A
 * task that cannot open its connections fails exactly so: the token lookup has
 * no connection (401), a permission check's parallel reads find too few (500).
 *
 * Boot now runs, before readiness, with the functions a request uses:
 *
 *   1. the pool: as many statements at once as the pool holds connections
 *      (`DB_POOL_MAX`), so every connection a request may need is open;
 *   2. the token lookup: an unknown secret must be answered "not found", which
 *      takes a read of `account_tokens` (a failed read answers `Validation error`);
 *   3. the project permission check for the creator of a session;
 *   4. that session's read.
 *
 * A refusal (403, 404) is an answer: the path works. Only a throw fails it. A
 * failed attempt is retried every `RETRY_MS`; each attempt is cut off after
 * `ATTEMPT_TIMEOUT_MS`. Readiness stays 503 until one attempt passes, so a task
 * that cannot serve never takes traffic. When it is still unhealthy after the
 * 120 s grace period (infra/terraform/modules/ecs-api), ECS replaces it; the
 * old tasks keep serving meanwhile (minimum healthy 100 %).
 */
import { randomBytes } from 'node:crypto';
import { projectSessions } from '@kortix/db';
import { isNotNull, sql } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import type { Actor } from '../iam/actor';
import { logger } from '../lib/logger';
import { validateAccountToken } from '../repositories/account-tokens';
import { isApiKeySecretConfigured } from '../shared/crypto';
import { db } from '../shared/db';
import { POOL_SIZE } from '../shared/db-holders';

export const ATTEMPT_TIMEOUT_MS = 5_000;
export const RETRY_MS = 2_000;
/** Sessions sampled per attempt: a session of an archived workspace has no read. */
const SAMPLE = 5;

export interface SampledSession {
  sessionId: string;
  projectId: string;
  createdBy: string;
}

export interface ServingPathDeps {
  /** Run `size` statements at once, so the pool opens `size` connections. Throws when one fails. */
  openPool: (size: number) => Promise<void>;
  /** Look up an unknown token. Throws when the lookup itself failed. */
  tokenLookup: () => Promise<'answered' | 'skipped'>;
  /** Up to `limit` sessions that name their creator. */
  sampleSessions: (limit: number) => Promise<SampledSession[]>;
  /** The permission check and the session read, as the session's creator. False: the workspace is gone. */
  readAsCreator: (session: SampledSession) => Promise<boolean>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export interface ServingPathReport {
  attempts: number;
  /** The read that passed: a session's, or only the token lookup when there is no session to read. */
  read: 'session' | 'token-only';
  ms: number;
}

export const servingPathDeps: ServingPathDeps = {
  async openPool(size) {
    // Each statement holds its connection for 20 ms, so the next one cannot reuse it.
    await Promise.all(Array.from({ length: size }, () => db.execute(sql`select pg_sleep(0.02)`)));
  },
  async tokenLookup() {
    if (!isApiKeySecretConfigured()) return 'skipped';
    const result = await validateAccountToken(`kortix_pat_${randomBytes(24).toString('hex')}`);
    // `Validation error` is the lookup's own failure; any other refusal is its answer.
    if (!result.isValid && result.error === 'Validation error') throw new Error('the token lookup failed');
    return 'answered';
  },
  async sampleSessions(limit) {
    const rows = await db
      .select({ sessionId: projectSessions.sessionId, projectId: projectSessions.projectId, createdBy: projectSessions.createdBy })
      .from(projectSessions)
      .where(isNotNull(projectSessions.createdBy))
      .limit(limit);
    return rows.filter((row): row is SampledSession => row.createdBy !== null);
  },
  async readAsCreator(session) {
    const { authorizeProjectAccess, loadProjectRow, loadVisibleSession } = await import('../projects/surface');
    const row = await loadProjectRow(session.projectId);
    if (!row) return false;
    // A browser sign-in of the session's creator: no token binding, the path a
    // dashboard read takes. Nothing here writes; a denial throws a 403.
    const actor: Actor = { userId: session.createdBy, accountId: row.accountId, credential: { kind: 'jwt' }, ctx: {} };
    try {
      await authorizeProjectAccess({ userId: session.createdBy, projectId: session.projectId, row, action: 'read', actor, isServiceAccount: false });
      await loadVisibleSession({ row, userId: session.createdBy, actor }, session.sessionId, null, null);
    } catch (error) {
      if (error instanceof HTTPException && error.status < 500) return true;
      throw error;
    }
    return true;
  },
  now: () => Date.now(),
  sleep: (ms) => Bun.sleep(ms),
};

/** One pass of the path. Throws on the first step that failed. */
export async function checkServingPathOnce(deps: ServingPathDeps = servingPathDeps): Promise<ServingPathReport['read']> {
  await deps.openPool(POOL_SIZE);
  await deps.tokenLookup();
  for (const session of await deps.sampleSessions(SAMPLE)) {
    if (await deps.readAsCreator(session)) return 'session';
  }
  return 'token-only';
}

function withTimeout<T>(work: Promise<T>, ms: number, sleep: (ms: number) => Promise<void>): Promise<T> {
  return Promise.race([
    work,
    sleep(ms).then(() => {
      throw new Error(`no answer within ${ms} ms`);
    }),
  ]);
}

/** Resolves once one pass succeeds; retries a failed pass until then. */
export async function proveServingPath(
  deps: ServingPathDeps = servingPathDeps,
  options: { attemptTimeoutMs?: number; retryMs?: number } = {},
): Promise<ServingPathReport> {
  const started = deps.now();
  for (let attempts = 1; ; attempts += 1) {
    try {
      const read = await withTimeout(checkServingPathOnce(deps), options.attemptTimeoutMs ?? ATTEMPT_TIMEOUT_MS, deps.sleep);
      const report: ServingPathReport = { attempts, read, ms: deps.now() - started };
      logger.info('[serving-path] a logged-in read went through; the task reports ready', { ...report });
      return report;
    } catch (error) {
      logger.warn('[serving-path] a logged-in read failed; the task stays unready', {
        attempt: attempts,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    await deps.sleep(options.retryMs ?? RETRY_MS);
  }
}
