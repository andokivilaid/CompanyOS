/** The connect cards read the workspace, and each state offers the one action that fits it. */
import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => ({ children, ...props }: HostProps) => React.createElement(name, props, children);

let connectors: unknown[] | undefined = [];
let models: unknown[] = [];
const pages: string[] = [];
mock.module('react-native', () => ({ View: host('view') }));
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, options: { defaultValue: string }) => options.defaultValue }),
}));
mock.module('@tanstack/react-query', () => ({ useQueryClient: () => ({ invalidateQueries: () => {} }) }));
mock.module('@kortix/sdk/react', () => ({
  qk: { project: { modelPicker: () => ['models'] } },
  useWorkspaceModels: () => models,
}));
mock.module('@/components/icons/ai-plan-icon', () => ({ AiPlanIcon: host('plan') }));
mock.module('@/components/session/connector-handshake', () => ({ ConnectorAppMark: host('mark') }));
mock.module('@/components/ui/button', () => ({ Button: host('button') }));
mock.module('@/components/ui/icon', () => ({ Icon: host('icon') }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/lib/icons', () => ({ CheckIcon: 'check' }));
mock.module('@/lib/kortix-web', () => ({ KORTIX_WEB_URL: 'https://kortix.example.test' }));
mock.module('@/lib/projects/hooks', () => ({
  projectKeys: { connectors: () => ['connectors'] },
  useConnectors: () => ({ data: connectors ? { connectors } : undefined, isPending: false }),
}));
mock.module('@/lib/utils/open-browser', () => ({ openBrowserUntilClosed: async (url: string) => void pages.push(url) }));
mock.module('./layout', () => ({ kids: (value: unknown) => (Array.isArray(value) ? value : []) }));

let GenuiConnectApps: typeof import('./connect-apps').GenuiConnectApps;
let Handoff: typeof import('@/components/session/tool/shared/connector-handoff-context').ConnectorHandoffContext;
beforeAll(async () => {
  ({ GenuiConnectApps } = await import('./connect-apps'));
  ({ ConnectorHandoffContext: Handoff } = await import('@/components/session/tool/shared/connector-handoff-context'));
});

const requests: unknown[] = [];
let tree: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => tree?.unmount());
  requests.length = 0;
  pages.length = 0;
  models = [];
  connectors = [];
});

const app = (slug: string, name: string, extra: object = {}) => ({ id: slug, type: 'ConnectApp', partial: false, props: { app: slug, name, ...extra } });
function render(apps: unknown[], { mounted = true, streaming = false } = {}) {
  const card = React.createElement(GenuiConnectApps, { props: { apps }, streaming } as never);
  act(() => {
    tree = create(
      mounted ? (
        <Handoff.Provider value={{ projectId: 'project', sessionId: 'session', requestConnect: (r) => requests.push(r) }}>{card}</Handoff.Provider>
      ) : (
        card
      ),
    );
  });
  return tree!.root;
}
const buttons = (root: ReactTestInstance) => root.findAll((n) => n.type === ('button' as never));
const labels = (root: ReactTestInstance) => buttons(root).map((n) => n.props.accessibilityLabel);

test('each state offers its own action', () => {
  connectors = [
    { slug: 'gmail', name: 'Gmail', provider: 'composio', state: 'needs_account' },
    { slug: 'stripe', name: 'Stripe', provider: 'composio', state: 'connected' },
    { slug: 'unsplash', name: 'Unsplash', provider: 'openapi', state: 'needs_account' },
    { slug: 'notion', name: 'Notion', provider: 'composio', state: 'error', status: 'error' },
  ];
  const root = render([app('gmail', 'Gmail'), app('stripe', 'Stripe'), app('unsplash', 'Unsplash'), app('notion', 'Notion'), app('canva', 'Canva'), app('claude', 'Claude')]);
  expect(labels(root)).toEqual(['Connect Gmail', 'Set up Unsplash', 'Fix Notion', 'Add Canva', 'Connect Claude']);
  expect(JSON.stringify(tree!.toJSON())).toContain('Connected');
});

test('Connect hands the app, its owner and the session to the sign-in sheet', () => {
  connectors = [{ slug: 'gmail', name: 'Gmail', provider: 'composio', state: 'needs_account' }];
  const root = render([app('gmail', 'Gmail', { owner: 'workspace' })]);
  act(() => buttons(root)[0]!.props.onPress());
  expect(requests).toEqual([expect.objectContaining({ projectId: 'project', slug: 'gmail', label: 'Gmail', owner: 'project', sessionId: 'session' })]);
});

test('a plan opens the Models page with no return link, and reads connected once its models run', async () => {
  const root = render([app('chatgpt', 'ChatGPT')]);
  await act(async () => buttons(root)[0]!.props.onPress());
  expect(pages).toEqual(['https://kortix.example.test/workspaces/project/settings/models']);
  act(() => tree!.unmount());
  models = [{ providerID: 'kortix', provider: 'codex', enabled: true, available: true }];
  expect(labels(render([app('chatgpt', 'ChatGPT')]))).toEqual([]);
});

test('with no hand-off, or while it streams, the apps show without a button', () => {
  expect(labels(render([app('gmail', 'Gmail')], { mounted: false }))).toEqual([]);
  act(() => tree!.unmount());
  expect(labels(render([app('gmail', 'Gmail')], { streaming: true }))).toEqual([]);
});
