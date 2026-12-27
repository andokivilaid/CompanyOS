import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { mockIamEngineAllowAll } from './helpers/iam-mocks';

const actions: string[] = [];
mockIamEngineAllowAll((action) => { actions.push(action); });
const { actingTokenBinding, actorForUser, actorOf } = await import('../iam/actor');
const { assertAuthorized } = await import('../iam/authorize');

test('the IAM fixture keeps token-binding exports and the existing allow-all overrides', async () => {
  const actor = actorForUser('fixture-user', 'fixture-account');
  expect(await actingTokenBinding(actor)).toEqual({ tokenId: undefined, binding: null });
  expect(await actingTokenBinding({
    ...actor,
    credential: { kind: 'jwt', boundWorkspaceId: 'fixture-workspace' },
  })).toEqual({
    tokenId: 'oauth-workspace:fixture-workspace',
    binding: {
      projectId: 'fixture-workspace', agentGrant: null,
      serviceAccountId: null, sessionId: null, scopes: null,
    },
  });

  const app = new Hono<{ Variables: { userId: string } }>();
  app.get('/', async (c) => {
    c.set('userId', 'request-user');
    return c.json(await actorOf(c, 'request-account'));
  });
  const response = await app.request('/');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    userId: 'request-user', accountId: 'request-account', credential: { kind: 'jwt' }, ctx: {},
  });
  await expect(assertAuthorized(actor, 'account.delete')).resolves.toBeUndefined();
  expect(actions).toEqual(['account.delete']);
});
