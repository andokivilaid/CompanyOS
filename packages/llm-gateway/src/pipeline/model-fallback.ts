import type { GatewayAttemptFailure } from '../domain';

/**
 * Why a different model answered a request than the one the caller named.
 * `reason` is a stable machine code; `detail` is a short human sentence.
 */
export interface ModelFallback {
  reason: string;
  detail?: string;
}

/** The answer's model identity, attached to a chat completion (and each SSE chunk) when another model answered. */
export interface ModelIdentity {
  requested_model: string;
  served_model: string;
  fallback: ModelFallback;
}

const MAX_DETAIL_CHARS = 300;

function cleanDetail(message: string | undefined): string | undefined {
  const detail = message?.replace(/[\r\n\t]+/g, ' ').trim();
  if (!detail) return undefined;
  return detail.length > MAX_DETAIL_CHARS ? `${detail.slice(0, MAX_DETAIL_CHARS - 3)}...` : detail;
}

/** A stable `reason` code and a readable `detail` for the attempt that made the chain move. */
export function fallbackFromFailure(failure: GatewayAttemptFailure): ModelFallback {
  const code = typeof failure.code === 'string' ? failure.code : '';
  const detail = cleanDetail(failure.message);
  let reason: string;
  if (failure.stage === 'resolve' || failure.stage === 'held') {
    reason = code || `http_${failure.status ?? 0}`;
  } else if (code && !/^\d+$/.test(code) && code !== 'upstream_error') {
    reason = code;
  } else if (failure.status === 400 || failure.status === 413 || failure.status === 422) {
    reason = 'invalid_request';
  } else if (failure.status === 401 || failure.status === 402 || failure.status === 403) {
    reason = 'provider_auth';
  } else if (failure.status === 404) {
    reason = 'model_not_found';
  } else if (failure.status === 429) {
    reason = 'rate_limited';
  } else if (failure.status === undefined) {
    reason = 'network_error';
  } else if (failure.status >= 500) {
    reason = 'upstream_unavailable';
  } else {
    reason = `http_${failure.status}`;
  }
  return {
    reason,
    ...(detail ? { detail } : {}),
  };
}

/**
 * The model identity to show when `servedModel` differs from `requestedModel`,
 * else `null`. The first failure that kept the requested model from answering
 * explains the fallback; a project route that picked another model before any
 * attempt is reported as `route_policy`.
 */
export function modelIdentity(input: {
  requestedModel: string;
  servedModel: string;
  routeModel: string;
  attemptFailures: readonly GatewayAttemptFailure[];
}): ModelIdentity | null {
  const { requestedModel, servedModel, routeModel, attemptFailures } = input;
  if (requestedModel === servedModel) return null;
  const failure =
    attemptFailures.find((attempt) => attempt.routeModel === routeModel) ?? attemptFailures[0];
  const fallback: ModelFallback = failure
    ? fallbackFromFailure(failure)
    : routeModel !== requestedModel
      ? {
          reason: 'route_policy',
          detail: `The request was routed to ${routeModel} by the project routing policy.`,
        }
      : { reason: 'fallback' };
  return { requested_model: requestedModel, served_model: servedModel, fallback };
}

/** A header-safe (printable ASCII, bounded) form of `value`, or null if nothing is left. */
export function headerSafe(value: string | undefined, maxChars = 200): string | null {
  if (!value) return null;
  const clean = value.replace(/[\r\n\t]+/g, ' ').replace(/[^\x20-\x7e]/g, '?').trim();
  if (!clean) return null;
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 3)}...` : clean;
}
