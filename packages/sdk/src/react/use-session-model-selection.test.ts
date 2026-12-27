import { afterEach, expect, spyOn, test } from 'bun:test';
import { createElement, useLayoutEffect } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { configureKortix } from '../core/http/config';
import { KortixWorkspaceProvider } from './route-project';
import { useSessionModelSelection, type SessionModelSelection } from './use-session-model-selection';
import { runIdentityResets } from './identity-reset-registry';
import type { Model } from '../core/runtime/runtime-types';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
function model(id: string): Model {
  const modalities = { text: true, audio: false, image: false, video: false, pdf: false };
  return { id, name: id, providerID: 'kortix', api: { id, url: '', npm: '' },
    capabilities: { temperature: false, reasoning: false, attachment: false, toolcall: true, input: modalities, output: modalities, interleaved: false },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } }, limit: { context: 1000, output: 100 },
    status: 'active', options: {}, headers: {}, release_date: '2026-01-01' };
}
const originalFetch = globalThis.fetch;
const A = { providerID: 'kortix', modelID: 'model-a' };
const B = { providerID: 'kortix', modelID: 'model-b' };
const C = { providerID: 'kortix', modelID: 'model-c' };
let root: ReactTestRenderer | undefined;
let selection: SessionModelSelection | undefined;
const writes: string[] = [];
let modelChanges = 0;
// The thread's runtime id (`sessionId`) differs from the durable id (`projectSessionId`).
const THREAD = { sessionId: 'ses_synthetic_runtime', projectSessionId: 'synthetic-project-session' };
let props: Partial<Parameters<typeof useSessionModelSelection>[0]> = THREAD;
/** Runs once inside the next commit, before that render's passive effects. */
let onCommit: (() => void) | undefined;
function Probe() {
  selection = useSessionModelSelection({ onModelChanged: () => { modelChanges++; }, providers: {
    all: [{ id: 'kortix', name: 'Kortix', source: 'custom', env: [], options: {}, models: { 'model-a': model('model-a'), 'model-b': model('model-b'), 'model-c': model('model-c') } }],
    connected: ['kortix'], default: { kortix: 'model-a' },
  }, ...props });
  useLayoutEffect(() => {
    const run = onCommit;
    onCommit = undefined;
    run?.();
  });
  return null;
}
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  selection = undefined;
  globalThis.fetch = originalFetch;
  writes.length = 0;
  props = THREAD;
  modelChanges = 0;
  onCommit = undefined;
  runIdentityResets();
});

/** Every write hangs for ever: a picker that waits for the API never moves. */
function mockApi() {
  configureKortix({ backendUrl: 'http://synthetic.local/v1', getToken: async () => 'synthetic-token' });
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method !== 'GET') {
      writes.push(`${request.method} ${new URL(request.url).pathname}`);
      return new Promise<Response>(() => {});
    }
    return Response.json({ accountDefault: null, projectDefault: null, platformDefault: 'kortix/model-a', agentDefaults: {}, freeTier: false });
  }, { preconnect: originalFetch.preconnect });
}
async function render(next: typeof props = props) {
  props = next;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = createElement(QueryClientProvider, { client }, createElement(KortixWorkspaceProvider, { projectId: 'synthetic-project' }, createElement(Probe)));
  await act(async () => {
    root?.unmount();
    root = create(tree);
  });
}
const pick = (key: typeof A) => act(() => { selection?.model.set(key, { recent: true }); });

test('a pick shows at once and writes nothing; the next send takes the last pick', async () => {
  mockApi();
  await render();
  expect(selection?.model.sendKey).toEqual(A);
  pick(B);
  expect(selection?.model.currentKey).toEqual(B);
  pick(A);
  pick(B);
  expect(selection?.model.sendKey).toEqual(B);
  expect(modelChanges).toBe(3);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(writes).toEqual([]);
});

test('an automatic seed is not reported as a pick', async () => {
  mockApi();
  await render();
  act(() => { selection?.model.set(B, { autoSeed: true }); });
  expect(selection?.model.sendKey).toEqual(B);
  expect(modelChanges).toBe(0);
});

test("a remounted thread keeps the pick over its agent's own model", async () => {
  mockApi();
  const agents = [{ name: 'synthetic-agent', mode: 'primary' as const, permission: [], options: {}, model: A }];
  await render({ ...THREAD, agents });
  pick(B);
  await render();
  expect(selection?.model.sendKey).toEqual(B);
});

test('a pick made while the computer boots carries into the live thread', async () => {
  mockApi();
  await render({ sessionId: THREAD.projectSessionId, projectSessionId: THREAD.projectSessionId });
  pick(B);
  await render(THREAD);
  // The start stash seeds the launch model once the thread mounts.
  act(() => { selection?.model.set(A, { autoSeed: true }); });
  expect(selection?.model.sendKey).toEqual(B);
});

test('a pick stays in its own session', async () => {
  mockApi();
  await render();
  pick(B);
  await render({ sessionId: 'ses_other_runtime', projectSessionId: 'other-project-session', projectSession: { metadata: { model: 'kortix/model-a', model_source: 'explicit' } } });
  expect(selection?.model.sendKey).toEqual(A);
  await render(THREAD);
  expect(selection?.model.sendKey).toEqual(B);
});

test('a pick made while an older one settles is not overwritten, and still counts as unsent', async () => {
  mockApi();
  await render({ ...THREAD, projectSession: { metadata: {} }, lastPromptModel: A });
  pick(B);
  // The prompt that carried B reaches the transcript, which settles B; the person picks A before that write runs.
  onCommit = () => selection?.model.set(A, { recent: true });
  await render({ ...THREAD, projectSession: { metadata: {} }, lastPromptModel: B });
  expect(selection?.model.sendKey).toEqual(A);
  // B's fallback says nothing about A.
  await render({ ...THREAD, projectSession: fellBack('model-b', 2_000), lastPromptModel: B });
  expect(selection?.model.sendKey).toEqual(A);
});

test('switching to an agent that has its own model keeps the pick', async () => {
  mockApi();
  const agent = (name: string, own: typeof A) => ({ name, mode: 'primary' as const, permission: [], options: {}, model: own });
  // A composer with no durable session; `use-session-agent-switch.test.ts` covers one that has it.
  await render({ sessionId: THREAD.sessionId, projectSessionId: undefined, agents: [agent('first', A), agent('second', C)] });
  pick(B);
  act(() => { selection?.agent.set('second'); });
  expect(selection?.agent.current?.name).toBe('second');
  expect(selection?.model.sendKey).toEqual(B);
});

test('a CLI or API model switch outranks an older pick, and a pick made after it wins', async () => {
  mockApi();
  await render({ ...THREAD, projectSession: { metadata: {} } });
  pick(B);
  await render({ ...THREAD, projectSession: { metadata: { model: 'kortix/model-a', model_source: 'explicit', model_picked_at: 1_000 } } });
  expect(selection?.model.sendKey).toEqual(A);
  pick(B);
  expect(selection?.model.sendKey).toEqual(B);
});

const fellBack = (from: string, atMs: number) => ({ metadata: { model: 'kortix/model-c', model_source: 'fallback', model_fallback_from: `kortix/${from}`, model_fallback_at: atMs } });

// The gateway moves a session off a model that cannot serve. That says nothing
// about a pick no prompt has carried yet.
test('a fallback of the running turn leaves an unsent pick alone, and outranks it once it was sent', async () => {
  mockApi();
  await render({ ...THREAD, projectSession: { metadata: {} }, lastPromptModel: A });
  pick(B);
  await render({ ...THREAD, projectSession: fellBack('model-a', 1_000), lastPromptModel: A });
  expect(selection?.model.sendKey).toEqual(B);
  // The prompt that carried B reached the transcript, then B could not serve either.
  await render({ ...THREAD, projectSession: fellBack('model-a', 1_000), lastPromptModel: B });
  expect(selection?.model.sendKey).toEqual(B);
  await render({ ...THREAD, projectSession: fellBack('model-a', 2_000), lastPromptModel: B });
  expect(selection?.model.sendKey).toEqual(C);
  // The next prompt ran on the fallback: the old pick stays outranked.
  await render({ ...THREAD, projectSession: fellBack('model-a', 2_000), lastPromptModel: C });
  expect(selection?.model.sendKey).toEqual(C);
});

test.each(['together', 'row first', 'transcript first'])('a pick that fell back while the thread was closed yields to the fallback (%s)', async (order) => {
  mockApi();
  await render({ ...THREAD, projectSession: { metadata: {} }, lastPromptModel: A });
  pick(B);
  // B was sent and could not serve; the reopened thread learns both at once or one by one.
  if (order === 'row first') await render({ ...THREAD, projectSession: fellBack('model-b', 2_000) });
  if (order === 'transcript first') await render({ ...THREAD, projectSession: undefined, lastPromptModel: B });
  await render({ ...THREAD, projectSession: fellBack('model-b', 2_000), lastPromptModel: B });
  expect(selection?.model.sendKey).toEqual(C);
});

// Switch times are the server's: a browser clock an hour off must not matter.
test.each([-3_600_000, 3_600_000])('a pick made before the session row loads stands until a later switch (clock off by %d ms)', async (skew) => {
  mockApi();
  const server = Date.now();
  const switched = (atMs: number) => ({ metadata: { model: 'kortix/model-a', model_source: 'explicit', model_picked_at: atMs } });
  const now = spyOn(Date, 'now').mockReturnValue(server + skew);
  try {
    await render({ ...THREAD, projectSession: undefined });
    pick(B);
    await render({ ...THREAD, projectSession: switched(server - 60_000) });
    expect(selection?.model.sendKey).toEqual(B);
    await render({ ...THREAD, projectSession: switched(server + 60_000) });
    expect(selection?.model.sendKey).toEqual(A);
  } finally {
    now.mockRestore();
  }
});

test("a boot composer's leftover seed does not outrank the session's own model", async () => {
  mockApi();
  const agents = [{ name: 'synthetic-agent', mode: 'primary' as const, permission: [], options: {}, model: A }];
  const projectSession = { metadata: { model: 'kortix/model-b', model_source: 'explicit' } };
  await render({ sessionId: THREAD.projectSessionId, projectSession, agents });
  await render({ ...THREAD, projectSession });
  expect(selection?.model.sendKey).toEqual(B);
});
