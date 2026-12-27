import { beforeEach, expect, mock, test } from 'bun:test';

import { ApiError } from '../../http/api/errors';
import { configureKortix } from '../../http/config';
import { updateAgentConfig } from './agent-config';
import { setAgentConnectorAccess } from './connectors';
import { isHeldWrite } from './held-write';

let nextResponse: { status: number; body: unknown } = { status: 200, body: {} };
beforeEach(() => {
  globalThis.fetch = mock(async () =>
    new Response(JSON.stringify(nextResponse.body), { status: nextResponse.status, headers: { 'content-type': 'application/json' } }),
  ) as unknown as typeof fetch;
});
configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'token' });

const HELD = {
  held: true as const,
  change_request: { cr_id: 'cr-9', number: 9, url: 'https://kortix.example.test/review?id=cr:cr-9' },
  message: 'Nothing was saved yet: a person must merge change request #9 to apply this change.',
};
const caught = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error);

test('a write the API held for a person (202) is a held write: the agent config and the connector access writes', async () => {
  nextResponse = { status: 202, body: { ok: true, agent: 'support', schema_version: 3, block: {}, ...HELD } };
  expect(isHeldWrite(await caught(updateAgentConfig('P1', 'support', { connectors: [] })))).toBe(true);
  nextResponse = { status: 202, body: { ok: true, agent: 'support', slug: 'gmail', ...HELD } };
  expect(isHeldWrite(await caught(setAgentConnectorAccess('P1', 'support', 'gmail', [])))).toBe(true);
});

test('any other failure is not: a refusal, a conflict, a server error, a network error, nothing', () => {
  for (const status of [400, 403, 404, 409, 500, 503]) expect(isHeldWrite(new ApiError('refused', { status }))).toBe(false);
  expect(isHeldWrite(new TypeError('Failed to fetch'))).toBe(false);
  expect(isHeldWrite(null)).toBe(false);
  expect(isHeldWrite(undefined)).toBe(false);
  expect(isHeldWrite('202')).toBe(false);
});

test('an error from another copy of the SDK (no shared ApiError class) still reads by its status', () => {
  expect(isHeldWrite({ name: 'ApiError', message: 'held', status: 202 })).toBe(true);
});
