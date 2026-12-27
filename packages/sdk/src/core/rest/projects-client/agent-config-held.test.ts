import { beforeEach, expect, mock, test } from 'bun:test';

import { ApiError } from '../../http/api/errors';
import { configureKortix } from '../../http/config';
import { agentConfigHeld, getAgentConfig, updateAgentConfig } from './agent-config';

let calls: string[] = [];
let nextResponse: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(() => {
  calls = [];
  globalThis.fetch = mock(async (url: unknown) => {
    calls.push(String(url));
    return new Response(JSON.stringify(nextResponse.body), {
      status: nextResponse.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'token' });

/** The 202 body of an agent config save the API holds for a person: the route's body plus the held answer. */
const HELD_WIRE = {
  ok: true,
  agent: 'support',
  schema_version: 3,
  block: { connectors: ['gmail'], behavior: { prompt: 'Answer tickets.' } },
  held: true as const,
  change_request: { cr_id: 'cr-4', number: 4, url: 'https://kortix.example.test/review?id=cr:cr-4' },
  reason: { code: 'config_level_insufficient', text: 'Saving this change needs manage on /Config/agents/support.yaml. Its author has write there.' },
  message: 'Nothing was saved yet: a person must merge change request #4 to apply this change.',
};
const caughtError = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error);

test('an agent config save the API holds (202) throws the held answer, never resolves as saved', async () => {
  nextResponse = { status: 202, body: HELD_WIRE };
  const error = await caughtError(updateAgentConfig('P1', 'support', { connectors: ['gmail'] }));
  expect(error instanceof ApiError).toBe(true);
  expect(error).toMatchObject({ status: 202, code: 'agent_config_held', message: HELD_WIRE.message });
  expect(agentConfigHeld(error)).toEqual({ status: 'held', ...HELD_WIRE });
  expect(calls).toEqual(['http://test.local/workspaces/P1/agents/support/config']);
});

test('a saved agent config resolves as before; another error is no suggestion', async () => {
  nextResponse = { status: 200, body: { ok: true, agent: 'support', schema_version: 3, block: { behavior: { prompt: 'Hi' } } } };
  expect(await updateAgentConfig('P1', 'support', { behavior: { prompt: 'Hi' } })).toEqual({
    ok: true,
    agent: 'support',
    schema_version: 3,
    block: { behavior: { prompt: 'Hi' } },
  });
  // A body with `held: true` and no change request is not a held answer.
  nextResponse = { status: 200, body: { ok: true, agent: 'support', schema_version: 3, block: null, held: true, message: 'x' } };
  expect((await updateAgentConfig('P1', 'support', {})).block).toBeNull();
  expect(agentConfigHeld(new ApiError('Not found', { status: 404, code: 'agent_not_found' }))).toBeNull();
  // Another write's held answer is not this one's.
  expect(agentConfigHeld(new ApiError('held', { status: 202, code: 'connector_rules_held', details: HELD_WIRE }))).toBeNull();
  expect(agentConfigHeld(new Error('x'))).toBeNull();
  expect(agentConfigHeld(null)).toBeNull();
});

test('the read carries the caller\'s level on the agent\'s file and their open suggestion (path_access on)', async () => {
  nextResponse = {
    status: 200,
    body: {
      agent: 'support',
      schema_version: 3,
      editable: true,
      default_agent: null,
      block: { behavior: { prompt: 'Suggested prompt' } },
      access: { level: 'write', saves: ['prompt', 'model', 'skills'] },
      suggestion: { cr_id: 'cr-4', number: 4, revision: 2 },
    },
  };
  const read = await getAgentConfig('P1', 'support');
  expect(read.access).toEqual({ level: 'write', saves: ['prompt', 'model', 'skills'] });
  expect(read.suggestion).toEqual({ cr_id: 'cr-4', number: 4, revision: 2 });
  expect(read.block?.behavior?.prompt).toBe('Suggested prompt');
});
