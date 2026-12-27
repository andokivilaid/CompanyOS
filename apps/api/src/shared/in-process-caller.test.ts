/**
 * An in-process replay (an approved access request runs its grant route in this process, projects/lib/grant-requests.ts)
 * is judged by the act-as route list like an HTTP request: under a live act-as context a forbidden route answers 403
 * `impersonation_invalid` before it runs. Outside one, or for a read, the guard says nothing.
 */
import { describe, expect, test } from 'bun:test';
import { runWithContext } from '../lib/request-context';
import { actAsInProcessRefusal } from './in-process-caller';
import { setImpersonationContext } from './impersonation';

const actingAs = <T>(fn: () => T): T =>
  runWithContext('POST', '/v1/projects/p1/asks/a1/answer', () => {
    setImpersonationContext({ grantId: crypto.randomUUID(), targetAccountId: crypto.randomUUID(), impersonatorUserId: crypto.randomUUID() });
    return fn();
  });

const call = (path: string, method: string) => new Request(`http://localhost${path}`, { method });

describe('actAsInProcessRefusal', () => {
  test('under act-as, a grant route replayed in-process → 403 impersonation_invalid, on both mounts', async () => {
    for (const [path, method] of [
      ['/v1/projects/p1/agents/scout/grants', 'POST'],
      ['/v1/workspaces/p1/agents/scout/grants', 'POST'],
      ['/v1/drives/d1/access', 'PUT'],
      ['/v1/projects/p1/secrets/s1/grant', 'POST'],
    ] as const) {
      const refused = actingAs(() => actAsInProcessRefusal(call(path, method)));
      expect([path, refused?.status]).toEqual([path, 403]);
      expect(await refused!.json()).toEqual({ error: 'Impersonation grant is not valid', code: 'impersonation_invalid' });
    }
  });

  test('under act-as, a read replayed in-process runs (the folder check reads who has access)', () => {
    expect(actingAs(() => actAsInProcessRefusal(call('/v1/drives/d1/access?path=%2Fa', 'GET')))).toBeNull();
  });

  test('without act-as, the same grant route runs', () => {
    expect(runWithContext('POST', '/v1/x', () => actAsInProcessRefusal(call('/v1/projects/p1/agents/scout/grants', 'POST')))).toBeNull();
    expect(actAsInProcessRefusal(call('/v1/projects/p1/agents/scout/grants', 'POST'))).toBeNull();
  });
});
