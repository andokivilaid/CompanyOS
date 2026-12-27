/**
 * KRTX-4437: restart, recover, stop, delete and restore each guard the session
 * with the same owner/manager gate and differ only in their refusal wording,
 * their capability and what they do with a tombstoned session. Pinned per
 * route through the real handlers (access and lifecycle services mocked at
 * their module seams) so the five copies can become one helper unchanged.
 *
 * Stop, delete and restore open to account session oversight
 * (`{ oversight: true }`): they show no content and start nothing. Restart
 * and recover boot a box, whose first turn may be the session's stored
 * `initial_prompt`: an oversight-only caller gets 403 `session_read_only`.
 *
 * Restart, recover and stop also ask, for a session the caller cannot run,
 * whether the caller may read it (a trigger reader, a spawn ancestor, My
 * Kortix for its person): such a session answers 403 `session_read_only`
 * instead of 404. Delete and restore never ask.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import * as realAccess from '../lib/access';
import * as realAgentAccess from '../lib/agent-access';
import * as realLifecycle from '../session-lifecycle';
import { sessionRestoreUntil } from '../session-log-purge';

const PROJECT_ID = '33333333-3333-4333-8333-333333333333';
const ACCOUNT_ID = '44444444-4444-4444-8444-444444444444';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '55555555-5555-4555-8555-555555555555';
const DELETED_AT = '2026-11-06T00:00:00.000Z';

let loadedProject: { row: { accountId: string; projectId: string }; userId: string } | null;
let visibleSession: { row: Record<string, unknown>; canManageLifecycle: boolean } | null;
/** The answer of the read-only lookup (`triggerReaderRead`, `spawnAncestorRead`, `personRead`). */
let readableSession: { row: Record<string, unknown>; canManageLifecycle: boolean } | null;
/** True: the caller sees the session only through account session oversight (`{ oversight: true }`). */
let oversightOnly: boolean;
let calls: string[];

mock.module('../lib/access', () => ({
  ...realAccess,
  loadProjectForUser: async (_c: unknown, _projectId: string, action: string) => {
    calls.push(`load:${action}`);
    return loadedProject;
  },
  assertProjectCapability: async (_c: unknown, _u: string, _a: string, _p: string, action: string) => {
    calls.push(`capability:${action}`);
  },
  loadVisibleSession: async (
    _loaded: unknown,
    _sessionId: string,
    _callerSessionId: unknown,
    _kortixSessionId: unknown,
    options?: { triggerReaderRead?: boolean; oversight?: boolean },
  ) => {
    if (options?.triggerReaderRead) {
      calls.push('readable');
      return readableSession;
    }
    calls.push('visible');
    return oversightOnly && options?.oversight !== true ? null : visibleSession;
  },
}));
// Restart boots a box for the session's agent, so it also applies the agent
// grant (the integration test `integration-session-restart-agent-gate-http`
// proves the refusal); here it is one step in the gate order.
mock.module('../lib/agent-access', () => ({
  ...realAgentAccess,
  resolveAndAuthorizeAgent: async () => {
    calls.push('agent');
    return null;
  },
}));
mock.module('../session-lifecycle', () => ({
  ...realLifecycle,
  restartSession: async () => {
    calls.push('service:restart');
    return { status: 409, body: { error: 'x' } };
  },
  stopSession: async () => {
    calls.push('service:stop');
    return { status: 409, body: { error: 'x' } };
  },
  deleteSession: async () => {
    calls.push('service:delete');
    return { ok: true, restore_until: '2026-12-06T00:00:00.000Z' };
  },
  restoreSession: async () => {
    calls.push('service:restore');
    return { ok: true };
  },
}));
mock.module('../session-lifecycle/recover-lost-session', () => ({
  recoverLostSession: async () => {
    calls.push('service:recover');
    return { ok: true };
  },
}));
mock.module('../subagent-notice', () => ({ stoppedSubagentNotice: async () => null }));

const { projectsApp } = await import('../lib/app');
(await import('./session-runtime')).registerSessionRuntimeRoutes();
(await import('./project-sessions')).registerProjectSessionsRoutes();

function request(method: string, suffix: string, sessionId = SESSION_ID) {
  const application = new Hono<{ Variables: { userId: string; authType: string } }>();
  application.use('*', async (c, next) => {
    c.set('userId', USER_ID);
    c.set('authType', 'pat');
    await next();
  });
  application.route('/v1/projects', projectsApp);
  return application.request(`/v1/projects/${PROJECT_ID}/sessions/${sessionId}${suffix}`, { method });
}

beforeEach(() => {
  calls = [];
  loadedProject = { row: { accountId: ACCOUNT_ID, projectId: PROJECT_ID }, userId: USER_ID };
  visibleSession = { row: { sessionId: SESSION_ID, metadata: {} }, canManageLifecycle: true };
  readableSession = null;
  oversightOnly = false;
});

const tombstoned = () => ({
  row: { sessionId: SESSION_ID, metadata: { deletedAt: DELETED_AT } },
  canManageLifecycle: true,
});

// [name, method, suffix, 403 text, capability asserted before the session load, service, read-only action]
const routes: Array<[string, string, string, string, string | null, string, string | null]> = [
  ['restart', 'POST', '/restart', 'Only the session owner or an account owner/admin can restart this session', null, 'restart', 'restart'],
  ['recover', 'POST', '/recover', 'Only the session owner or an account owner/admin can continue this session', null, 'recover', 'recover'],
  ['stop', 'POST', '/stop', 'Only the session owner or an account owner/admin can stop this session', 'project.session.stop', 'stop', 'stop'],
  ['delete', 'DELETE', '', 'Only the session owner or a workspace manager can stop this session', null, 'delete', null],
  ['restore', 'POST', '/restore', 'Only the session owner or a workspace manager can restore this session', null, 'restore', null],
];

describe('the owner/manager session gate of restart, recover, stop, delete and restore', () => {
  for (const [name, method, suffix, refusal, capability, service, readOnlyAction] of routes) {
    describe(name, () => {
      test('400s a non-UUID session id before any load', async () => {
        const response = await request(method, suffix, 'not-a-uuid');
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: 'Invalid session id' });
        expect(calls).toEqual([]);
      });

      test("404s an unknown project at floor 'session', loading nothing else", async () => {
        loadedProject = null;
        const response = await request(method, suffix);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: 'Not found' });
        expect(calls).toEqual(['load:session']);
      });

      test('404s a session the caller can neither run nor read; the service never runs', async () => {
        visibleSession = null;
        const response = await request(method, suffix);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: 'Not found' });
        expect(calls).toEqual([
          'load:session',
          ...(capability ? [`capability:${capability}`] : []),
          'visible',
          // The read-only lookup, then whether oversight alone reads it (`readsThroughOversightOnly`).
          ...(readOnlyAction ? ['readable', 'visible'] : []),
        ]);
      });

      if (readOnlyAction) {
        test('403s session_read_only for a session the caller may only read; the service never runs', async () => {
          visibleSession = null;
          readableSession = { row: { sessionId: SESSION_ID, metadata: {} }, canManageLifecycle: false };
          const response = await request(method, suffix);
          expect(response.status).toBe(403);
          expect(await response.json()).toEqual({
            error: `You can read this session, but you cannot ${readOnlyAction} it. Its owner or an account owner or admin can.`,
            code: 'session_read_only',
          });
          expect(calls.some((entry) => entry.startsWith('service:'))).toBe(false);
        });

        test('404s a read-only session that is deleted', async () => {
          visibleSession = null;
          readableSession = tombstoned();
          const response = await request(method, suffix);
          expect(response.status).toBe(404);
          expect(await response.json()).toEqual({ error: 'Not found' });
        });
      } else {
        test('404s a session the caller may only read: this route has no read-only answer', async () => {
          visibleSession = null;
          readableSession = { row: { sessionId: SESSION_ID, metadata: {} }, canManageLifecycle: false };
          const response = await request(method, suffix);
          expect(response.status).toBe(404);
          expect(calls).not.toContain('readable');
        });
      }

      test('403s a member who is neither the owner nor a manager, with this route\'s wording', async () => {
        visibleSession = { row: { sessionId: SESSION_ID, metadata: {} }, canManageLifecycle: false };
        const response = await request(method, suffix);
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: refusal });
        expect(calls).toEqual(['load:session', ...(capability ? [`capability:${capability}`] : []), 'visible']);
      });

      if (name === 'restart' || name === 'recover') {
        test("an account admin who sees another person's private session only through oversight gets 403 session_read_only: the action boots a box, whose first turn may be the session's stored prompt", async () => {
          oversightOnly = true;
          const response = await request(method, suffix);
          expect(response.status).toBe(403);
          expect(((await response.json()) as { code: string }).code).toBe('session_read_only');
          expect(calls.some((entry) => entry.startsWith('service:'))).toBe(false);
        });
      } else {
        test("an account admin who sees another person's private session only through oversight reaches the service: a content-free action", async () => {
          oversightOnly = true;
          await request(method, suffix);
          expect(calls).toContain(`service:${service}`);
        });
      }

      test('an owner or manager reaches the service', async () => {
        await request(method, suffix);
        expect(calls).toEqual([
          'load:session',
          ...(capability ? [`capability:${capability}`] : []),
          'visible',
          ...(name === 'restart' ? ['agent'] : []),
          `service:${service}`,
        ]);
      });
    });
  }

  // The tombstone rule differs per route: restart and recover refuse a deleted
  // session; stop, delete (idempotent) and restore (its whole point) do not.
  for (const [name, method, suffix] of routes.slice(0, 2)) {
    test(`${name}: 404s a tombstoned session before the manager check`, async () => {
      visibleSession = { ...tombstoned(), canManageLifecycle: false };
      const response = await request(method, suffix);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Not found' });
      expect(calls.some((entry) => entry.startsWith('service:'))).toBe(false);
    });
  }

  test('stop: a tombstoned session still reaches the stop service', async () => {
    visibleSession = tombstoned();
    await request('POST', '/stop');
    expect(calls).toContain('service:stop');
  });

  test('delete: a tombstoned session answers the first stamp and deletes nothing', async () => {
    visibleSession = tombstoned();
    const response = await request('DELETE', '');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      restore_until: sessionRestoreUntil(DELETED_AT)?.toISOString(),
    });
    expect(calls).not.toContain('service:delete');
  });

  test('delete: a tombstoned session is still refused to a non-manager', async () => {
    visibleSession = { ...tombstoned(), canManageLifecycle: false };
    expect((await request('DELETE', '')).status).toBe(403);
  });

  test('restore: a tombstoned session reaches the restore service', async () => {
    visibleSession = tombstoned();
    await request('POST', '/restore');
    expect(calls).toContain('service:restore');
  });
});
