/** Behavioral coverage of the Models page's default-effort picker through the
 * real SDK and React Query. Only the IAM probe, the toasts and the DOM-only
 * dropdown primitives are stubbed; the component under test is unchanged. */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { configureKortix, type KortixProject } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode, createElement } from 'react';
import { type ReactTestRenderer, act, create } from 'react-test-renderer';

let calls: { url: string; method: string; body: unknown }[] = [];
let toastCalls: { kind: 'success' | 'error'; message: string }[] = [];
let canManage = true;
let failWrite = false;
let releaseWrite: (() => void) | undefined;

const realToast = await import('../../primitives/toast');
mock.module('../../primitives/toast', () => ({
  ...realToast,
  successToast: (message: string) => toastCalls.push({ kind: 'success', message }),
  errorToast: (message: string) => toastCalls.push({ kind: 'error', message }),
}));
mock.module('../../internal/lib/use-project-can', () => ({
  useProjectCan: () => ({ allowed: canManage }),
  useProjectCans: () => ({}),
}));

function Passthrough({ children }: { children?: ReactNode }) {
  return createElement('div', null, children);
}
function EffortGroup(props: Record<string, unknown>) {
  return createElement('effort-group', props);
}
function EffortItem(props: Record<string, unknown>) {
  return createElement('effort-item', props);
}
const realMenu = await import('../../primitives/dropdown-menu');
mock.module('../../primitives/dropdown-menu', () => ({
  ...realMenu,
  DropdownMenu: Passthrough,
  DropdownMenuTrigger: Passthrough,
  DropdownMenuContent: Passthrough,
  DropdownMenuRadioGroup: EffortGroup,
  DropdownMenuRadioItem: EffortItem,
}));

const { ProjectDefaultEffortPicker } = await import('./project-default-effort-picker');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const savedProject = {
  project_id: 'proj-1',
  account_id: 'acc-1',
  name: 'Triage',
  repo_url: 'https://github.com/acme/triage.git',
  default_branch: 'main',
  manifest_path: 'kortix.yaml',
  status: 'active',
  metadata: {},
  default_reasoning_effort: null,
  last_opened_at: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
} as unknown as KortixProject;

const mounted: ReactTestRenderer[] = [];
const clients: QueryClient[] = [];
const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

beforeEach(() => {
  calls = [];
  toastCalls = [];
  canManage = true;
  failWrite = false;
  releaseWrite = undefined;
  configureKortix({
    backendUrl: 'http://api.test/v1',
    getToken: async () => 'token',
    fetch: async (url, init = {}) => {
      const path = String(url).split('?')[0];
      const method = init.method ?? 'GET';
      if (method === 'PUT' && /\/workspaces\/proj-1\/default-reasoning-effort$/.test(path)) {
        const body = JSON.parse(String(init.body));
        calls.push({ url: path, method, body });
        await new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
        return Response.json(
          failWrite ? { message: 'effort write failed' } : { ...savedProject, default_reasoning_effort: body.effort },
          { status: failWrite ? 500 : 200 },
        );
      }
      if (method === 'GET' && /\/(projects|workspaces)\/proj-1$/.test(path)) return Response.json(savedProject);
      throw new Error(`Unexpected request: ${method} ${path}`);
    },
  });
});

afterEach(async () => {
  await act(async () => {
    releaseWrite?.();
    await tick();
    for (const renderer of mounted.splice(0)) renderer.unmount();
  });
  for (const client of clients.splice(0)) client.clear();
});

async function mount(effort: string | null = null) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  client.setQueryData(qk.project.summary('proj-1'), { ...savedProject, default_reasoning_effort: effort });
  clients.push(client);
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      createElement(QueryClientProvider, { client }, createElement(ProjectDefaultEffortPicker, { projectId: 'proj-1' })),
    );
    await tick();
  });
  mounted.push(renderer);
  return { client, renderer };
}

const group = (renderer: ReactTestRenderer) => renderer.root.findByType(EffortGroup);
const trigger = (renderer: ReactTestRenderer) =>
  renderer.root.find((node) => node.props['data-testid'] === 'project-default-effort' && typeof node.type !== 'string');
async function choose(renderer: ReactTestRenderer, value: string) {
  await act(async () => {
    group(renderer).props.onValueChange(value);
    await tick();
  });
}
async function finishWrite() {
  await act(async () => {
    expect(releaseWrite).toBeDefined();
    releaseWrite!();
    await tick();
  });
}

describe('ProjectDefaultEffortPicker', () => {
  test('an unset default reads Automatic and offers the effort ladder', async () => {
    const { renderer } = await mount();
    expect(group(renderer).props.value).toBe('__automatic__');
    const options = renderer.root.findAllByType(EffortItem);
    expect(options.map((option) => option.props.value)).toEqual([
      '__automatic__', 'none', 'low', 'medium', 'high', 'xhigh', 'max',
    ]);
    expect(options[0].props.children).toBe('Automatic');
    expect(trigger(renderer).props['aria-label']).toBe('Default reasoning effort');
    expect(trigger(renderer).props.disabled).toBe(false);
    expect(calls).toEqual([]);
  });

  test('a selection sends the exact SDK PUT, disables while pending, and repaints from the summary cache', async () => {
    const { renderer, client } = await mount();
    await choose(renderer, 'high');
    expect(calls).toEqual([
      { url: 'http://api.test/v1/workspaces/proj-1/default-reasoning-effort', method: 'PUT', body: { effort: 'high' } },
    ]);
    expect(trigger(renderer).props.disabled).toBe(true);
    await finishWrite();
    expect(client.getQueryData<KortixProject>(qk.project.summary('proj-1'))?.default_reasoning_effort).toBe('high');
    expect(group(renderer).props.value).toBe('high');
    expect(trigger(renderer).props.disabled).toBe(false);
    expect(toastCalls).toEqual([]);
  });

  test('Automatic clears a stored effort with null', async () => {
    const { renderer, client } = await mount('max');
    expect(group(renderer).props.value).toBe('max');
    await choose(renderer, '__automatic__');
    expect(calls[0]?.body).toEqual({ effort: null });
    await finishWrite();
    expect(client.getQueryData<KortixProject>(qk.project.summary('proj-1'))?.default_reasoning_effort).toBeNull();
    expect(group(renderer).props.value).toBe('__automatic__');
  });

  test('a rejected write keeps the saved effort and reports one error', async () => {
    failWrite = true;
    const { renderer, client } = await mount('low');
    await choose(renderer, 'high');
    await finishWrite();
    expect(calls).toHaveLength(1);
    expect(group(renderer).props.value).toBe('low');
    expect(client.getQueryData<KortixProject>(qk.project.summary('proj-1'))?.default_reasoning_effort).toBe('low');
    expect(toastCalls).toEqual([{ kind: 'error', message: 'effort write failed' }]);
  });

  test('without project.settings.write the picker renders nothing', async () => {
    canManage = false;
    const { renderer } = await mount('medium');
    expect(renderer.toJSON()).toBeNull();
    expect(calls).toEqual([]);
  });
});
