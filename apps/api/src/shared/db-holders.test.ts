import { describe, expect, test } from 'bun:test';
import { instrumentSql } from '@kortix/db';
import { Hono } from 'hono';
import { runWithContext } from '../lib/request-context';
import { auditApiRequest } from '../middleware/audit';
import type { AppEnv } from '../types';
import { attachInboundAuditScope, runWorkerTick, setInboundAuditEntrypoint } from './audit-scope';
import { createDbHolders, holderLabel } from './db-holders';

/** A pool of 3 connections on a clock that moves only when the test moves it. */
function pool() {
  let now = 0;
  const lines: Array<Record<string, unknown>> = [];
  const holders = createDbHolders({ poolSize: 3, now: () => now, warn: (_message, fields) => lines.push(fields) });
  return { holders, lines, advance: (ms: number) => (now += ms) };
}

describe('createDbHolders', () => {
  test('healthy traffic never logs: many operations at once, each settling under the hold bound', () => {
    const { holders, lines, advance } = pool();
    for (let i = 0; i < 200; i += 1) {
      const ends = Array.from({ length: 10 }, () => holders.track('GET /v1/accounts', 'statement'));
      advance(400);
      for (const end of ends) end();
    }
    expect(lines).toEqual([]);
  });

  test('one slow operation below the pool size never logs', () => {
    const { holders, lines, advance } = pool();
    holders.track('GET /v1/slow', 'statement');
    advance(20_000);
    holders.track('GET /v1/accounts', 'statement');
    holders.track('GET /v1/accounts', 'statement');
    expect(lines).toEqual([]);
  });

  test('a saturated pool logs once and names the oldest holders first', () => {
    const { holders, lines, advance } = pool();
    holders.track('background', 'transaction');
    advance(9_000);
    holders.track('GET /v1/workspaces/:id/change-requests/:id', 'statement');
    holders.track('GET /v1/workspaces/:id/change-requests/:id', 'statement');
    advance(1_500);
    holders.track('GET /v1/workspaces/:id/sessions', 'statement');

    expect(lines).toEqual([
      {
        pool_size: 3,
        inflight: 4,
        held: 3,
        oldest_ms: 10_500,
        holders: [
          { label: 'background', kind: 'transaction', n: 1, oldest_ms: 10_500 },
          { label: 'GET /v1/workspaces/:id/change-requests/:id', kind: 'statement', n: 2, oldest_ms: 1_500 },
          { label: 'GET /v1/workspaces/:id/sessions', kind: 'statement', n: 1, oldest_ms: 0 },
        ],
      },
    ]);
  });

  test('a pool that stays saturated logs at most once per interval', () => {
    const { holders, lines, advance } = pool();
    for (let i = 0; i < 3; i += 1) holders.track('GET /v1/a', 'statement');
    advance(1_000);
    holders.track('GET /v1/b', 'statement');
    advance(29_000);
    holders.track('GET /v1/b', 'statement');
    expect(lines).toHaveLength(1);
    advance(1_000);
    holders.track('GET /v1/b', 'statement');
    expect(lines).toHaveLength(2);
  });

  test('a settled operation stops counting, and settling twice is harmless', () => {
    const { holders, lines, advance } = pool();
    const ends = [holders.track('GET /v1/a', 'statement'), holders.track('GET /v1/a', 'statement'), holders.track('GET /v1/a', 'statement')];
    advance(5_000);
    ends[0]();
    ends[0]();
    holders.track('GET /v1/b', 'statement');
    expect(lines).toEqual([]); // two held, below the pool size
    advance(1_000);
    holders.track('GET /v1/c', 'statement');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ inflight: 4, held: 3 });
  });

  test('a transaction counts as one connection, whatever runs inside it', () => {
    const { holders, lines, advance } = pool();
    const pending = () => new Promise<never>(() => {});
    // The postgres.js shape `instrumentSql` wraps; no query and no transaction ever settles.
    interface Connection {
      unsafe: () => Promise<never>;
      savepoint: (callback: (sql: Connection) => unknown) => Promise<never>;
    }
    const connection: Connection = {
      unsafe: pending,
      savepoint: (callback) => (callback(connection), pending()),
    };
    const begin = (callback: (sql: Connection) => unknown) => (callback(connection), pending());
    const sql = instrumentSql({ begin }, (kind) => holders.track('GET /v1/a', kind));
    const transaction = () =>
      void sql.begin((tx) => {
        void tx.unsafe().then();
        void tx.savepoint((nested) => void nested.unsafe().then());
      });

    transaction();
    transaction();
    advance(5_000);
    transaction(); // two of three connections are held; the third is taken now
    expect(lines).toEqual([]);

    advance(1_000);
    transaction(); // waits for a connection
    expect(lines).toEqual([
      {
        pool_size: 3,
        inflight: 4,
        held: 3,
        oldest_ms: 6_000,
        holders: [{ label: 'GET /v1/a', kind: 'transaction', n: 4, oldest_ms: 6_000 }],
      },
    ]);
  });
});

describe('holderLabel', () => {
  /** The label a handler's database operation gets, through the router and the middleware that names the route. */
  async function labelIn(template: string, path: string): Promise<string> {
    const app = new Hono<AppEnv>();
    app.use('*', auditApiRequest);
    app.use('/v1/*', (_c, next) => next());
    app.get(template, (c) => c.text(holderLabel()));
    app.notFound((c) => c.text(holderLabel()));
    return runWithContext('GET', path, async () => {
      attachInboundAuditScope({ owner: 'edge', method: 'GET' });
      return (await app.request(path)).text();
    });
  }

  test.each([
    ['/v1/workspaces/:workspaceId/agents/:name', '/v1/workspaces/acme/agents/jane-doe'],
    ['/v1/setup-links/secret/:token', '/v1/setup-links/secret/synthetic-credential'],
    ['/v1/p/:sandboxId/:port/*', '/v1/p/box/8000/home/jane-doe/notes.txt'],
  ])('a request is its route template, never its path: %s', async (template, path) => {
    expect(await labelIn(template, path)).toBe(`GET ${template}`);
  });

  test('a request no route matched names no part of its path', async () => {
    expect(await labelIn('/v1/accounts', '/v1/synthetic-credential')).toBe('unrouted request');
  });

  test('a WebSocket upgrade is its class', () => {
    const label = runWithContext('GET', '/v1/tunnel/ws', () => {
      attachInboundAuditScope({ owner: 'edge', method: 'GET' });
      setInboundAuditEntrypoint('ws_upgrade', 'ws:/v1/tunnel/ws');
      return holderLabel();
    });
    expect(label).toBe('ws:/v1/tunnel/ws');
  });

  test('a background job is its worker, and work with no scope is background', async () => {
    expect(await runWorkerTick('job-queue', () => holderLabel())).toBe('worker:job-queue');
    expect(holderLabel()).toBe('background');
  });
});
