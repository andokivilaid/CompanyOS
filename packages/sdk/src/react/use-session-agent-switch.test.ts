import { afterEach, expect, test } from 'bun:test';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { configureKortix } from '../core/http/config';
import { KortixWorkspaceProvider } from './route-project';
import { useSessionModelSelection, type SessionModelSelection } from './use-session-model-selection';
import { runIdentityResets } from './identity-reset-registry';
import { qk } from './query-keys';
import type { Agent, ProviderListResponse } from '../core/runtime/runtime-types';
import type { ProjectSession } from '../core/rest/projects-client/sessions';

// KRTX-5912: an agent pick in a durable session is a switch of that session
// (`PUT …/sessions/:id/agent`), and the composer shows the agent the session
// saves. Without a durable session the pick stays local.

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
// A cache change renders before the next timer, as in react-dom and React
// Native. This renderer alone schedules the render as a task of its own.
notifyManager.setNotifyFunction((notify) => { act(notify); });
const until = async (ready: () => boolean) => {
  for (const deadline = Date.now() + 4_000; !ready() && Date.now() < deadline; ) await new Promise((resolve) => setTimeout(resolve, 2));
};
const agent = (name: string): Agent => ({ name, mode: 'primary', permission: [], options: {} });
const AGENTS = [agent('kortix'), agent('reviewer')];
const model = (modelID: string) => ({ providerID: 'kortix', modelID });
const PROVIDERS: Pick<ProviderListResponse, 'connected' | 'default'> & { all: unknown[] } = {
  all: [{ id: 'kortix', name: 'Kortix', models: Object.fromEntries(['model-a', 'model-b', 'model-c'].map((id) => [id, { id, name: id }])) }],
  connected: ['kortix'],
  default: {},
};
const SESSION_PATH = '/v1/workspaces/synthetic-project/sessions/synthetic-project-session';
const originalFetch = globalThis.fetch;
let root: ReactTestRenderer | undefined;
let selection: SessionModelSelection | undefined;
let projectSessionId: string | undefined = 'synthetic-project-session';
let savedAgent = 'kortix';
let sessionMetadata: Record<string, unknown> = {};
let agents: Agent[] | undefined = AGENTS;
let agentDefaults: Record<string, string> = {};
/** Set to hold the switch request until it resolves. */
let hold: Promise<void> | null = null;
/** The switch lands, but its answer is an error (a request that timed out). */
let landsAnyway = false;
let refuse: { status: number; body: Record<string, string> } | null = null;
const writes: Array<{ path: string; body: unknown }> = [];
const toasts: string[] = [];

function Probe() {
  selection = useSessionModelSelection({ agents, providers: PROVIDERS as ProviderListResponse, sessionId: 'ses_synthetic_runtime', projectSessionId, projectSession: { metadata: sessionMetadata }, boundAgentName: 'kortix', defaultAgentName: 'kortix' });
  return null;
}
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  selection = undefined;
  globalThis.fetch = originalFetch;
  projectSessionId = 'synthetic-project-session';
  savedAgent = 'kortix';
  sessionMetadata = {};
  agents = AGENTS;
  agentDefaults = {};
  hold = null;
  landsAnyway = false;
  refuse = null;
  writes.length = 0;
  toasts.length = 0;
  runIdentityResets();
});

function mockApi() {
  configureKortix({ backendUrl: 'http://synthetic.local/v1', getToken: async () => 'synthetic-token', onToast: (_level, message) => { toasts.push(message); } });
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method === 'PUT' && path === `${SESSION_PATH}/agent`) {
      const body: { agent_name: string } = await request.json();
      writes.push({ path, body });
      await hold;
      if (landsAnyway) savedAgent = body.agent_name;
      if (refuse) return Response.json(refuse.body, { status: refuse.status });
      const previous = savedAgent;
      savedAgent = body.agent_name;
      return Response.json({ agent_name: body.agent_name, previous_agent: previous, applied_live: false });
    }
    if (request.method === 'GET' && path === SESSION_PATH) {
      return Response.json({ session_id: 'synthetic-project-session', project_id: 'synthetic-project', agent_name: savedAgent, metadata: sessionMetadata });
    }
    return Response.json({ accountDefault: null, projectDefault: null, platformDefault: 'kortix/model-a', agentDefaults, freeTier: false });
  }, { preconnect: originalFetch.preconnect });
}
const tree = (client: QueryClient) =>
  createElement(QueryClientProvider, { client }, createElement(KortixWorkspaceProvider, { projectId: 'synthetic-project' }, createElement(Probe)));
async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false, onError: () => { toasts.push('the host default'); } } } });
  await act(async () => {
    root = create(tree(client));
  });
  // Let the session row read land.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return client;
}

test('a pick in a durable session switches it through PUT …/agent; the composer then shows the saved agent', async () => {
  mockApi();
  const client = await mount();
  expect(selection?.agent.current?.name).toBe('kortix');
  await act(async () => { selection?.agent.set('reviewer'); });
  await until(() => selection?.agent.current?.name === 'reviewer');
  expect(writes).toEqual([{ path: `${SESSION_PATH}/agent`, body: { agent_name: 'reviewer' } }]);
  expect(selection?.agent.current?.name).toBe('reviewer');
  expect(client.getQueryData<ProjectSession>(qk.project.session('synthetic-project', 'synthetic-project-session'))?.agent_name).toBe('reviewer');
  client.clear();
});

test("a refused switch toasts the server's reason and keeps the saved agent", async () => {
  mockApi();
  refuse = { status: 409, body: { error: 'This session is working. Switch the agent when it is idle, or stop it first.', code: 'SESSION_BUSY' } };
  const client = await mount();
  await act(async () => { selection?.agent.set('reviewer'); });
  expect(writes).toHaveLength(1);
  expect(toasts).toEqual(['This session is working. Switch the agent when it is idle, or stop it first.']);
  expect(selection?.agent.current?.name).toBe('kortix');
  client.clear();
});

test('the saved agent outranks a local pick: another client switched the session, this one shows it', async () => {
  mockApi();
  savedAgent = 'reviewer';
  const client = await mount();
  expect(selection?.agent.current?.name).toBe('reviewer');
  client.clear();
});

test('a composer with no durable session (a new chat) keeps the pick local and writes nothing', async () => {
  mockApi();
  projectSessionId = undefined;
  const client = await mount();
  await act(async () => { selection?.agent.set('reviewer'); });
  expect(writes).toEqual([]);
  expect(selection?.agent.current?.name).toBe('reviewer');
  client.clear();
});

test("a saved agent outside this person's roster is still the one shown", async () => {
  mockApi();
  savedAgent = 'outsider';
  const client = await mount();
  expect(selection?.agent.current?.name).toBe('outsider');
  client.clear();
});

test('a session on the workspace default shows the default, never an older local pick', async () => {
  mockApi();
  // A local pick for this thread, made before it had a durable session.
  projectSessionId = undefined;
  const local = await mount();
  await act(async () => { selection?.agent.set('reviewer'); });
  expect(selection?.agent.current?.name).toBe('reviewer');
  act(() => root?.unmount());
  local.clear();
  projectSessionId = 'synthetic-project-session';
  savedAgent = 'default';
  const client = await mount();
  expect(selection?.agent.current?.name).toBe('kortix');
  expect(writes).toEqual([]);
  client.clear();
});

test('the models follow the saved agent, not an older local pick: a switch sends the new agent default', async () => {
  mockApi();
  agentDefaults = { kortix: 'model-a', reviewer: 'model-b' };
  // This browser picked kortix for this thread before the session was switched here.
  projectSessionId = undefined;
  const local = await mount();
  await act(async () => { selection?.agent.set('kortix'); });
  expect(selection?.model.sendKey).toEqual(model('model-a'));
  act(() => root?.unmount());
  local.clear();
  projectSessionId = 'synthetic-project-session';
  const client = await mount();
  expect(selection?.model.sendKey).toEqual(model('model-a'));
  await act(async () => { selection?.agent.set('reviewer'); await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(selection?.agent.current?.name).toBe('reviewer');
  expect(selection?.model.currentKey).toEqual(model('model-b'));
  expect(selection?.model.sendKey).toEqual(model('model-b'));
  client.clear();
});

test.each(['another client', 'this composer'])('a model picked for the session by %s stays across an agent switch, also to an agent with its own model', async (picker) => {
  mockApi();
  agentDefaults = { kortix: 'model-a', reviewer: 'model-b' };
  agents = [agent('kortix'), { ...agent('reviewer'), model: model('model-b') }];
  if (picker === 'another client') sessionMetadata = { model: 'kortix/model-c', model_source: 'explicit', model_picked_at: 1 };
  const client = await mount();
  if (picker === 'this composer') {
    // A default of the agent, until a person picks.
    expect(selection?.model.fromSession).toBe(false);
    await act(async () => { selection?.model.set(model('model-c'), { recent: true }); });
  }
  expect(selection?.model.sendKey).toEqual(model('model-c'));
  expect(selection?.model.fromSession).toBe(true);
  await act(async () => { selection?.agent.set('reviewer'); await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(selection?.agent.current?.name).toBe('reviewer');
  expect(selection?.model.sendKey).toEqual(model('model-c'));
  client.clear();
});

test("the saved agent's own model applies when the roster arrives after the session", async () => {
  mockApi();
  savedAgent = 'reviewer';
  agents = undefined;
  const client = await mount();
  expect(selection?.agent.current?.name).toBe('reviewer');
  agents = [agent('kortix'), { ...agent('reviewer'), model: model('model-b') }];
  await act(async () => { root?.update(tree(client)); });
  expect(selection?.model.sendKey).toEqual(model('model-b'));
  client.clear();
});

test('a send right after a pick waits for it: it then reads the picked agent and its model; nothing is pending after', async () => {
  mockApi();
  agentDefaults = { kortix: 'model-a', reviewer: 'model-b' };
  const client = await mount();
  expect(selection?.agent.pendingSwitch()).toBeNull();
  const request = Promise.withResolvers<void>();
  hold = request.promise;
  let sent: unknown = null;
  await act(async () => { selection?.agent.set('reviewer'); });
  const send = selection?.agent.pendingSwitch()?.then((ran) => { sent = [ran, selection?.agent.current?.name, selection?.model.sendKey]; });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(sent).toBeNull();
  request.resolve();
  await send;
  expect(sent).toEqual([true, 'reviewer', model('model-b')]);
  expect(selection?.agent.pendingSwitch()).toBeNull();
  client.clear();
});

test('a send right after a refused pick is told so, and the next send is not held', async () => {
  mockApi();
  refuse = { status: 409, body: { error: 'This session is working.', code: 'SESSION_BUSY' } };
  const client = await mount();
  let ran: boolean | undefined;
  await act(async () => { selection?.agent.set('reviewer'); ran = (await selection?.agent.pendingSwitch()) ?? undefined; });
  expect(ran).toBe(false);
  expect(toasts).toEqual(['This session is working.']);
  expect(selection?.agent.pendingSwitch()).toBeNull();
  client.clear();
});

test('a send waits for every pick made before the session settles, and the last pick decides it', async () => {
  mockApi();
  agentDefaults = { kortix: 'model-a', reviewer: 'model-b' };
  const client = await mount();
  const pickTwiceAroundASend = async (first: string, second: string) => {
    const firstRequest = Promise.withResolvers<void>();
    const secondRequest = Promise.withResolvers<void>();
    let sent: unknown = null;
    hold = firstRequest.promise;
    await act(async () => { selection?.agent.set(first); });
    void selection?.agent.pendingSwitch()?.then((ran) => { sent = [ran, selection?.agent.current?.name, selection?.model.sendKey]; });
    await act(async () => { selection?.agent.set(second); });
    hold = secondRequest.promise;
    const before = writes.length;
    firstRequest.resolve();
    await until(() => writes.length > before);
    // The first pick is done; the second is still switching the session.
    expect(sent).toBeNull();
    return async () => {
      secondRequest.resolve();
      await until(() => sent !== null);
      expect(selection?.agent.pendingSwitch()).toBeNull();
      return sent;
    };
  };
  const accepted = await pickTwiceAroundASend('kortix', 'reviewer');
  expect(await accepted()).toEqual([true, 'reviewer', model('model-b')]);

  const refusedLast = await pickTwiceAroundASend('reviewer', 'kortix');
  refuse = { status: 409, body: { error: 'This session is working.', code: 'SESSION_BUSY' } };
  expect(await refusedLast()).toEqual([false, 'reviewer', model('model-b')]);
  expect(toasts).toEqual(['This session is working.']);
  client.clear();
});

test('a send in a thread closed and opened again still waits for the pick made before', async () => {
  mockApi();
  const client = await mount();
  const request = Promise.withResolvers<void>();
  hold = request.promise;
  await act(async () => { selection?.agent.set('reviewer'); });
  act(() => root?.unmount());
  await act(async () => { root = create(tree(client)); });
  const ran: boolean[] = [];
  const send = selection?.agent.pendingSwitch()?.then((result) => { ran.push(result); });
  expect(send).toBeDefined();
  expect(ran).toEqual([]);
  request.resolve();
  await send;
  expect(ran).toEqual([true]);
  expect(selection?.agent.current?.name).toBe('reviewer');
  expect(selection?.agent.pendingSwitch()).toBeNull();
  client.clear();
});

test('sign-out forgets a pick that will never settle', async () => {
  mockApi();
  const client = await mount();
  hold = new Promise(() => {});
  await act(async () => { selection?.agent.set('reviewer'); selection?.agent.set('kortix'); });
  act(() => root?.unmount());
  client.clear();
  runIdentityResets();
  const next = await mount();
  expect(selection?.agent.pendingSwitch()).toBeNull();
  next.clear();
});

test('after a failed request the composer reads the session again: it shows the agent the session runs', async () => {
  mockApi();
  refuse = { status: 503, body: { error: 'The request took too long.', code: 'request_deadline' } };
  landsAnyway = true;
  const client = await mount();
  await act(async () => { selection?.agent.set('reviewer'); await selection?.agent.pendingSwitch(); });
  expect(toasts).toEqual(['The request took too long.']);
  expect(selection?.agent.current?.name).toBe('reviewer');
  client.clear();
});
