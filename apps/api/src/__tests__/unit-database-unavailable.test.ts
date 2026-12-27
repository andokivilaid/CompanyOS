/**
 * KRTX-5538: when the database refuses a new connection (a rotated password,
 * the pooler's authentication circuit breaker, a database that is starting),
 * no statement ran. The API answers a typed, retryable 503 instead of an
 * opaque 500, so the web client can retry and does not report every request.
 * The API still captures the error: the outage stays visible server-side.
 */
import { expect, mock, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';

const captured: unknown[] = [];
mock.module('../lib/sentry', () => ({
  captureException: (error: unknown) => captured.push(error),
  isSentryIgnoredError: () => false,
}));
const { installHttpErrors } = await import('../http-errors');

function driverError(code: string, message: string, name = 'PostgresError'): Error {
  return Object.assign(new Error(message), name === 'PostgresError' ? { name, code, severity: 'FATAL' } : { code });
}

for (const [label, cause, expected] of [
  ['28P01 rotated password', driverError('28P01', 'password authentication failed for user "postgres"'), 503],
  ['28000 refused role', driverError('28000', 'role "synthetic" is not permitted to log in'), 503],
  ['57P03 database starting', driverError('57P03', 'the database system is starting up'), 503],
  ['08001 cannot establish', driverError('08001', 'could not connect to server'), 503],
  ['pooler circuit breaker', driverError('XX000', '(ECIRCUITBREAKER) too many authentication failures, new connections are temporarily blocked'), 503],
  ['pooler auth query timeout', driverError('XX000', '(EAUTHQUERY) auth_query secret check timed out'), 503],
  ['connection refused', driverError('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:5432', 'Error'), 503],
  ['connect timeout', driverError('CONNECT_TIMEOUT', 'write CONNECT_TIMEOUT 127.0.0.1:5432', 'Error'), 503],
  // A statement that may already have run, or an error about the data: a 500.
  ['other XX000', driverError('XX000', 'synthetic internal error'), 500],
  ['connection closed mid-query', driverError('CONNECTION_CLOSED', 'write CONNECTION_CLOSED 127.0.0.1:5432', 'Error'), 500],
  ['08006 connection failure', driverError('08006', 'server closed the connection unexpectedly'), 500],
  ['serialization failure', driverError('40001', 'could not serialize access'), 500],
  ['unique violation', driverError('23505', 'duplicate key value'), 500],
] as const) {
  test(`${label} returns ${expected}`, async () => {
    captured.length = 0;
    const app = new OpenAPIHono();
    installHttpErrors(app);
    app.get('/v1/workspaces/synthetic/connections', () => {
      throw Object.assign(new Error('Failed query: select synthetic_private_column', { cause }), {
        name: 'DrizzleQueryError',
      });
    });
    const response = await app.request('/v1/workspaces/synthetic/connections');
    expect(response.status).toBe(expected);
    const body = await response.json();
    expect(JSON.stringify(body)).not.toContain('synthetic_private_column');
    expect(captured).toHaveLength(1);
    if (expected === 503) {
      expect(body).toEqual({
        error: true,
        message: 'Kortix is briefly unavailable. Try again in a moment.',
        status: 503,
        code: 'database_unavailable',
      });
      expect(response.headers.get('retry-after')).toBe('10');
    } else {
      expect(body).toEqual({ error: true, message: 'Internal server error', status: 500 });
      expect(response.headers.get('retry-after')).toBeNull();
    }
  });
}
