import { expect, mock } from 'bun:test';
import { apps } from '@kortix/db';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// The real approval settlement persists its resume command. Only delivery is
// inert: this test must never wake a provider or run a session worker.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

type Claims = { sub: string; role?: string; kind?: string; groups?: string[]; act?: { sub: string; agent?: string; session_id?: string; on_behalf_of?: string } };
const claimsOf = (token: string): Claims => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());

/**
 * Who an App sign-in token names, per caller (apps/caller-identity.ts): a
 * person names themselves; an agent names itself (`act.on_behalf_of` records
 * who asked); My Kortix names its person; a service account names itself,
 * marked as a machine.
 */
function expectNamed(cell: AuthorizationMatrixCell, claims: Claims) {
  switch (cell.caller) {
    case 'person':
      expect(claims).toMatchObject({ sub: cell.userId });
      expect(claims.kind).toBeUndefined();
      expect(claims.act).toBeUndefined();
      return;
    case 'service-account':
      // A bot is a machine, never a person: marked like an agent, so humanOnly refuses it.
      expect(claims.sub).not.toBe(cell.userId);
      expect(claims).toMatchObject({ kind: 'agent', act: { sub: claims.sub } });
      expect(claims.role).toBeUndefined();
      return;
    case 'my-kortix':
      expect(claims).toMatchObject({ sub: cell.userId, kind: 'agent', act: { sub: `session:${cell.sessionId}`, session_id: cell.sessionId } });
      return;
    case 'named-agent':
    case 'child':
      // The agent is its own principal; the person who asked is a record only.
      expect(claims).toMatchObject({ kind: 'agent', act: { agent: 'fixture-agent', session_id: cell.sessionId, on_behalf_of: cell.userId } });
      expect(claims.sub).toBe(claims.act!.sub);
      expect(claims.sub).not.toBe(cell.userId);
      expect(claims.role).toBeUndefined();
      return;
    case 'cron':
      // Nobody prompted it: the agent alone, never the account member who owns the session.
      expect(claims).toMatchObject({ kind: 'agent', act: { agent: 'fixture-agent', session_id: cell.sessionId } });
      expect(claims.sub).toBe(claims.act!.sub);
      expect(claims.role).toBeUndefined();
      expect(claims.groups).toEqual([]);
      return;
  }
}

registerAuthorizationMatrix('apps-member-token', {
  'apps.tokens.create': async (cell: AuthorizationMatrixCell) => {
    const appId = crypto.randomUUID();
    await db.insert(apps).values({
      appId, accountId: cell.accountId, projectId: cell.projectId, slug: `matrix-${appId}`, name: 'Sales fixture',
      routeKey: appId.replaceAll('-', '').slice(0, 16), accessMode: 'project', createdBy: crypto.randomUUID(),
    });
    const member = cell.caller === 'service-account' || cell.role !== 'none';
    const response = await cell.request('apps.tokens.create', { params: { appId } });
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'apps.tokens.create' });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, 'apps.tokens.create');
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    } else {
      expect(response.status, `apps.tokens.create/${cell.caller}/${cell.role}`).toBe(member ? 200 : 403);
      if (member) expectNamed(cell, claimsOf((await response.json()).token));
    }
  },
});
