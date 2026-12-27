// A person's saved file scope per agent, and a session's own (Drive-style
// Access Plan A5.5, flag `path_access`): which of the person's own files a new
// session of the agent sees. The default is read and written per agent;
// `null` is the whole folder (decision AD84: it saves, it no longer removes), `[]` is none of the files.
import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { getAgentFileScope, setAgentFileScope, type AgentFileScope } from './agent-file-scope';
import { createWorkspaceSession } from './sessions';

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
let answer: unknown = {};

beforeEach(() => {
  calls = [];
  answer = {};
  globalThis.fetch = mock(async (input: unknown, init: RequestInit = {}) => {
    calls.push({ url: String(input), method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local/v1', getToken: async () => 'token' });

const saved: AgentFileScope = { agent_name: 'writer bot', file_scope: ['notes', 'plan.md'], updated_at: '2026-12-13T00:00:00.000Z' };

test('getAgentFileScope reads the caller’s default for one agent', async () => {
  answer = saved;
  expect(await getAgentFileScope('ws-1', 'writer bot')).toEqual(saved);
  expect(calls).toEqual([{ url: 'http://test.local/v1/workspaces/ws-1/agents/writer%20bot/file-scope', method: 'GET', body: undefined }]);
});

test('setAgentFileScope saves a list, and null saves the whole folder', async () => {
  answer = saved;
  await setAgentFileScope('ws-1', 'writer bot', ['notes', 'plan.md']);
  await setAgentFileScope('ws-1', 'writer bot', []);
  await setAgentFileScope('ws-1', 'writer bot', null);
  expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
    ['PUT', 'http://test.local/v1/workspaces/ws-1/agents/writer%20bot/file-scope', { file_scope: ['notes', 'plan.md'] }],
    ['PUT', 'http://test.local/v1/workspaces/ws-1/agents/writer%20bot/file-scope', { file_scope: [] }],
    ['PUT', 'http://test.local/v1/workspaces/ws-1/agents/writer%20bot/file-scope', { file_scope: null }],
  ]);
});

test('a session create sends its own file scope as given', async () => {
  answer = { session_id: 'ses-1' };
  await createWorkspaceSession('ws-1', { agent_name: 'writer', file_scope: ['a.md', 'notes/'], initial_prompt: 'hi' });
  await createWorkspaceSession('ws-1', { agent_name: 'writer', file_scope: [], initial_prompt: 'hi' });
  expect(calls.map((c) => (c.body as { file_scope?: unknown }).file_scope)).toEqual([['a.md', 'notes/'], []]);
});
