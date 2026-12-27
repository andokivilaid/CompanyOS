import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider, notifyManager } from '@tanstack/react-query';

const win = new Window({ url: 'https://example.test/', width: 1440, height: 900 });
const globals = globalThis as Record<string, unknown>;
for (const key of ['window', 'document', 'navigator', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  const value: unknown = Reflect.get(win, key);
  Object.defineProperty(globalThis, key, {
    value: typeof value === 'function' ? value.bind(win) : value,
    configurable: true,
  });
}
// The menu of a backup is a Base UI menu: it needs the DOM's own classes and events.
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}
for (const key of ['Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent']) {
  globals[key] = Reflect.get(win, key);
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
notifyManager.setScheduler(queueMicrotask);

/**
 * KRTX-5962: an agent follows the workspace's Routing until it gets its own
 * backup models, and Reset returns it. The SDK is the boundary; synthetic data only.
 */
type Chain = { models: string[]; fallbackOn: string };
let agents: Record<string, Chain>;
let canWrite: boolean;
let saved: unknown[];
let reset: unknown[];
/** What `useModelDefaults` returns; `data` is undefined until the defaults load. */
let defaults: { data: object | undefined; isLoading: boolean };
/** The inherited route of one model, as the preview route answers it. */
let inheritedOf: (model: string) => Promise<Chain>;
let workspaceModel: string;
let client: QueryClient;

const idle = { isPending: false, variables: undefined };
const realSdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...realSdk,
  previewGatewayRoute: async (_project: string, { requestedModel }: { requestedModel: string }) => {
    const { models, fallbackOn } = await inheritedOf(requestedModel);
    return {
      route: { policyId: 'project:default', primaryModel: requestedModel, fallbackModels: models, fallbackOn },
      models: [requestedModel, ...models].map((model) => ({ model, available: model !== 'acme/off' })),
    };
  },
}));
const realReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...realReact,
  useGatewayRoutingPolicy: () => ({
    data: { agents, effective: { defaultModel: workspaceModel, defaultFallback: { models: ['acme/workspace-backup'], fallbackOn: 'transient' } } },
    setAgent: { ...idle, mutate: (input: unknown) => saved.push(input) },
    resetAgent: { ...idle, mutate: (name: unknown) => reset.push(name) },
  }),
  useModelDefaults: () => ({ ...defaults, resolveDefaultFor: () => undefined }),
  useProjectModels: () => [],
}));
mock.module('../../internal/lib/use-project-can', () => ({ useProjectCan: () => ({ allowed: canWrite }) }));
const { AgentRoutingSection } = await import('./agent-routing-section');

let root: Root;
let host: HTMLElement;
const settle = () => act(async () => { await Bun.sleep(0); });
const show = async (pinnedModel?: string) => {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <AgentRoutingSection projectId="synthetic-project" agentName="reviewer" pinnedModel={pinnedModel} />
      </QueryClientProvider>,
    );
  });
  await settle();
};
const click = (label: string) => act(async () => button(label)?.click());
/** The menu button of one backup. */
const chip = (wire: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith(wire));
const remove = async (wire: string) => {
  const item = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent?.trim() === 'Remove');
  await act(async () => {
    chip(wire)?.click();
    for (let i = 0; i < 100 && !item(); i++) await Bun.sleep(5);
  });
  await act(async () => item()?.click());
};
const button = (label: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label);

beforeEach(() => {
  agents = {};
  canWrite = true;
  saved = [];
  reset = [];
  defaults = { data: {}, isLoading: false };
  inheritedOf = async () => ({ models: ['acme/backup'], fallbackOn: 'transient' });
  workspaceModel = 'acme/main';
  client = new QueryClient();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

test('an agent with no chain shows the inherited one, and Use my own starts from it', async () => {
  agents = { writer: { models: ['acme/other'], fallbackOn: 'any-error' } };
  await show();
  expect(host.textContent).toContain('Follows the workspace');
  expect(host.textContent).toContain('acme/backup');
  expect(host.textContent).not.toContain('acme/other');
  expect(button('Use workspace routing')).toBeUndefined();
  await act(async () => button('Use its own backups')?.click());
  expect(saved).toEqual([{ agentName: 'reviewer', chain: { models: ['acme/backup'], fallbackOn: 'transient' } }]);
});

test("an agent's own chain is shown in order, edited as a whole, and reset by name", async () => {
  agents = { reviewer: { models: ['acme/second', 'acme/off'], fallbackOn: 'any-error' } };
  await show();
  const text = host.textContent ?? '';
  expect(text).not.toContain('Follows the workspace');
  expect(text.indexOf('acme/second')).toBeLessThan(text.indexOf('acme/off'));
  // The model no request can reach (turned off, or not connected) is marked.
  expect(text.match(/Not connected/g)).toHaveLength(1);
  expect(chip('acme/off')?.textContent).toContain('Not connected');
  await remove('acme/second');
  expect(saved).toEqual([{ agentName: 'reviewer', chain: { models: ['acme/off'], fallbackOn: 'any-error' } }]);
  await act(async () => button('Use workspace routing')?.click());
  expect(reset).toEqual(['reviewer']);
});

test('a person who may not change models sees the chain without controls', async () => {
  canWrite = false;
  agents = { reviewer: { models: ['acme/second'], fallbackOn: 'any-error' } };
  await show();
  expect(host.textContent).toContain('acme/second');
  expect(chip('acme/second')).toBeUndefined();
  for (const label of ['Use workspace routing', 'Use its own backups', 'Add a backup']) {
    expect(button(label)).toBeUndefined();
  }
});

/** KRTX-5962 review: only the current model's own preview may become the agent's chain. */
const pinnedRoute = { models: ['acme/pinned-backup'], fallbackOn: 'any-error' };

test('while the inherited route loads, no chain is shown and Use my own saves nothing', async () => {
  const preview = Promise.withResolvers<Chain>();
  inheritedOf = () => preview.promise;
  await show('acme/pinned');
  expect(host.textContent).not.toContain('acme/workspace-backup');
  expect(button('Use its own backups')?.disabled).toBe(true);
  await click('Use its own backups');
  expect(saved).toEqual([]);
  preview.resolve(pinnedRoute);
  await settle();
  await click('Use its own backups');
  expect(saved).toEqual([{ agentName: 'reviewer', chain: pinnedRoute }]);
});

test('a failed preview says so, saves nothing, and Retry loads the route', async () => {
  inheritedOf = () => Promise.reject(new Error('synthetic failure'));
  await show('acme/pinned');
  expect(host.textContent).toContain('Could not load the routing policy.');
  expect(host.textContent).not.toContain('acme/workspace-backup');
  await click('Use its own backups');
  expect(saved).toEqual([]);
  inheritedOf = async () => pinnedRoute;
  await click('Retry');
  await settle();
  expect(host.textContent).not.toContain('Could not load the routing policy.');
  await click('Use its own backups');
  expect(saved).toEqual([{ agentName: 'reviewer', chain: pinnedRoute }]);
});

test("after a model change, the previous model's route is neither shown nor saved", async () => {
  await show('acme/first');
  expect(host.textContent).toContain('acme/backup');
  const preview = Promise.withResolvers<Chain>();
  inheritedOf = () => preview.promise;
  await show('acme/pinned');
  expect(host.textContent).not.toContain('acme/backup');
  await click('Use its own backups');
  expect(saved).toEqual([]);
  preview.resolve(pinnedRoute);
  await settle();
  expect(host.textContent).toContain('acme/pinned-backup');
  await click('Use its own backups');
  expect(saved).toEqual([{ agentName: 'reviewer', chain: pinnedRoute }]);
});

test('while a routing change is read again, the old route cannot be saved', async () => {
  await show('acme/pinned');
  const preview = Promise.withResolvers<Chain>();
  inheritedOf = () => preview.promise;
  await act(async () => void client.invalidateQueries());
  await click('Use its own backups');
  expect(saved).toEqual([]);
  preview.resolve(pinnedRoute);
  await settle();
  await click('Use its own backups');
  expect(saved).toEqual([{ agentName: 'reviewer', chain: pinnedRoute }]);
});

test("the workspace default never stands in for the agent's model while the model defaults are unknown", async () => {
  defaults = { data: undefined, isLoading: true };
  await show();
  await click('Use its own backups');
  expect(host.textContent).not.toContain('acme/backup');
  defaults = { data: undefined, isLoading: false };
  await show();
  await click('Use its own backups');
  expect(host.textContent).toContain('Could not load the routing policy.');
  expect(saved).toEqual([]);
  // A pinned model does not need the defaults.
  await show('acme/pinned');
  await click('Use its own backups');
  expect(saved).toEqual([{ agentName: 'reviewer', chain: { models: ['acme/backup'], fallbackOn: 'transient' } }]);
});

test('while the model defaults are read again, the old model cannot decide the chain', async () => {
  await show();
  const read = Promise.withResolvers<object>();
  const reading = client.fetchQuery({ queryKey: ['model-defaults', 'synthetic-project'], queryFn: () => read.promise });
  await settle();
  await click('Use its own backups');
  expect(saved).toEqual([]);
  await act(async () => {
    read.resolve({});
    await reading;
  });
  await settle();
  await click('Use its own backups');
  expect(saved).toHaveLength(1);
});

test.each([
  ['another model for the agent', 'model-defaults'],
  ['the workspace routing', 'gateway-routing-policy'],
])('while %s is being saved, the old chain cannot be saved', async (_change, key) => {
  await show();
  const put = Promise.withResolvers<void>();
  const saving = client.getMutationCache()
    .build(client, { mutationKey: [key, 'synthetic-project'], mutationFn: () => put.promise })
    .execute(undefined);
  await settle();
  await click('Use its own backups');
  expect(saved).toEqual([]);
  await act(async () => {
    put.resolve();
    await saving;
  });
  await settle();
  await click('Use its own backups');
  expect(saved).toHaveLength(1);
});

test('in a workspace with no default model, Use my own starts from the workspace chain', async () => {
  workspaceModel = '';
  await show();
  await click('Use its own backups');
  expect(saved).toEqual([{ agentName: 'reviewer', chain: { models: ['acme/workspace-backup'], fallbackOn: 'transient' } }]);
});

test("an agent's own chain stays editable while its preview fails", async () => {
  agents = { reviewer: { models: ['acme/second'], fallbackOn: 'any-error' } };
  inheritedOf = () => Promise.reject(new Error('synthetic failure'));
  await show();
  expect(host.textContent).not.toContain('Could not load the routing policy.');
  await remove('acme/second');
  expect(saved).toEqual([{ agentName: 'reviewer', chain: { models: [], fallbackOn: 'any-error' } }]);
});
