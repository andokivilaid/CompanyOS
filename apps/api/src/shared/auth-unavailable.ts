import { HTTPException } from 'hono/http-exception';

/** Seconds a client should wait before it retries a request auth could not check. */
export const AUTH_UNAVAILABLE_RETRY_AFTER_S = 5;

/**
 * The answer when the API could not check a credential at all: its lookup
 * failed (the database or the pooler refused the read), so nothing is known
 * about the credential.
 *
 * It used to be `401 Validation error`, the answer for a bad credential. Dev,
 * 2026-12-07: while the database pooler refused new clients, every user's valid
 * key drew that 401 on the tasks that could not connect, which read as "your
 * key is invalid", and a client that stops on 401 stopped. 503 with
 * `Retry-After` says what happened: try again shortly, the credential is fine.
 */
export function authUnavailable503(): HTTPException {
  const message = 'Authentication is temporarily unavailable. Retry shortly.';
  return new HTTPException(503, {
    message,
    res: new Response(JSON.stringify({ error: true, message, status: 503, code: 'auth_unavailable' }), {
      status: 503,
      headers: { 'content-type': 'application/json', 'retry-after': String(AUTH_UNAVAILABLE_RETRY_AFTER_S) },
    }),
  });
}
