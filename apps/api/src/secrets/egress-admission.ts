import { RELAY_ERROR_HEADER, RELAY_VERSION, RELAY_VERSION_HEADER } from '@kortix/api-contract/secret-relay';
import type { Context } from 'hono';
import { config } from '../config';
import { TokenBucketRateLimiter } from '../shared/rate-limit';

const CODE = 'workspace_secret_egress_limit';
const MESSAGE = 'This workspace has hit its sandbox secret egress limit. Retry later.';

// replica-local: both transports share the workspace bucket and slot count.
// ponytail: counts are per replica; use shared admission only if a fleet-wide ceiling is needed.
const limiter = new TokenBucketRateLimiter(CODE);
// replica-local: holds only workspaces with active requests; release deletes the last slot.
const inFlight = new Map<string, number>();

export class SecretEgressLimitError extends Error {
  readonly code = CODE;

  constructor(readonly retryAfterSeconds: number) {
    super(MESSAGE);
  }

  response(c: Context, streaming = false) {
    if (streaming) {
      c.header(RELAY_ERROR_HEADER, this.code);
      c.header(RELAY_VERSION_HEADER, String(RELAY_VERSION));
    }
    c.header('Retry-After', String(this.retryAfterSeconds));
    return c.json({ error: this.message, code: this.code, retry_after_seconds: this.retryAfterSeconds }, 429);
  }
}

/** After authorization and request checks, before the first upstream hop. */
export function acquireSecretEgress(workspaceId: string): () => void {
  const active = inFlight.get(workspaceId) ?? 0;
  if (active >= config.KORTIX_SECRET_EGRESS_MAX_IN_FLIGHT) throw new SecretEgressLimitError(1);
  const rate = limiter.check(workspaceId, {
    limit: config.KORTIX_SECRET_EGRESS_REQS_PER_MIN,
    windowMs: 60_000,
  });
  if (!rate.allowed) {
    throw new SecretEgressLimitError(Math.max(1, Math.ceil((rate.retryAfterMs ?? rate.resetMs) / 1000)));
  }
  inFlight.set(workspaceId, active + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (inFlight.get(workspaceId) ?? 1) - 1;
    if (remaining > 0) inFlight.set(workspaceId, remaining);
    else inFlight.delete(workspaceId);
  };
}
