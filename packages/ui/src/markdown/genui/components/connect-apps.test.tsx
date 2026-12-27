/** The connect cards read the workspace, and each state offers the one action that fits it. */
import { afterEach, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { qk } from '@kortix/sdk/react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { renderToStaticMarkup } from 'react-dom/server';

import type { GenuiComponentProps } from '../sdk';

const connects: unknown[][] = [];
const finalizes: unknown[][] = [];
const sdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...sdk,
  connectorConnect: async (...args: unknown[]) => {
    connects.push(args);
    return { connectUrl: 'https://provider.example.test/authorize', connectionId: 'connection' };
  },
  connectorFinalize: async (...args: unknown[]) => {
    finalizes.push(args);
    return { connected: true };
  },
}));
// The popup itself: start, then finalize.
mock.module('../../../internal/hooks/connectors/use-connect-link', () => ({
  runConnectLinkFlow: async (start: () => Promise<unknown>, finalize: () => Promise<unknown>) => {
    await start();
    await finalize();
  },
}));
mock.module('../../../session/models/use-model-connection-gate', () => ({
  useModelConnectionGate: () => ({ canConnectProvider: true, openConnectProvider: () => {}, modal: null }),
}));

const { GenuiConnectApps } = await import('./connect-apps');
const { SessionIdsProvider } = await import('../../../providers/session-ids');
const { PostedFileOwnerContext } = await import('../../../internal/stores/file-preview-store');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let tree: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  connects.length = 0;
  finalizes.length = 0;
});

const app = (slug: string, name: string, extra: object = {}) => ({ id: slug, type: 'ConnectApp', partial: false, props: { app: slug, name, ...extra } });
const CONNECTORS = [
  { slug: 'gmail', name: 'Gmail', provider: 'composio', state: 'needs_account' },
  { slug: 'stripe', name: 'Stripe', provider: 'composio', state: 'connected' },
  { slug: 'unsplash', name: 'Unsplash', provider: 'openapi', state: 'needs_account' },
  { slug: 'notion', name: 'Notion', provider: 'composio', state: 'error', status: 'error' },
];
function view(apps: unknown[], { workspace = true, streaming = false, posted }: { workspace?: boolean; streaming?: boolean; posted?: { projectId: string; sessionId: string } } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(qk.project.connectors('project'), { connectors: CONNECTORS });
  const card = <GenuiConnectApps {...({ props: { apps }, streaming } as unknown as GenuiComponentProps)} />;
  return (
    <QueryClientProvider client={client}>
      <PostedFileOwnerContext.Provider value={posted}>
        {workspace ? <SessionIdsProvider projectId="project" sessionId="session">{card}</SessionIdsProvider> : card}
      </PostedFileOwnerContext.Provider>
    </QueryClientProvider>
  );
}

test('each state offers its own action, and no card holds a sign-in link', () => {
  const html = renderToStaticMarkup(view([app('gmail', 'Gmail'), app('stripe', 'Stripe'), app('unsplash', 'Unsplash'), app('notion', 'Notion'), app('canva', 'Canva'), app('claude', 'Claude')]));
  const actions = [...html.matchAll(/aria-label="([^"]+)"/g)].map((match) => match[1]);
  expect(actions).toEqual(['Connect Gmail', 'Set up Unsplash', 'Fix Notion', 'Add Canva', 'Connect Claude']);
  expect(html.match(/data-connected="true"/g)).toHaveLength(1);
  expect(html).toContain('scope=all&amp;q=Canva');
  expect(html).not.toContain('/connect/');
});

const press = async (label: string) => {
  const button = tree!.root.find((node) => node.type === 'button' && node.props['aria-label'] === label);
  await act(async () => button.props.onClick({}));
};

test('Connect signs in for this session, and the row reads connected at once', async () => {
  act(() => void (tree = create(view([app('gmail', 'Gmail', { owner: 'workspace' })]))));
  await press('Connect Gmail');
  expect(connects).toEqual([['project', 'gmail', { owner: 'project', sessionId: 'session' }]]);
  expect(finalizes).toEqual([['project', 'gmail', { owner: 'project', connectionId: 'connection' }]]);
  expect(JSON.stringify(tree!.toJSON())).toContain('"data-connected":true');
});

test("in an Agent's chat the sign-in tells the session that posted the card", async () => {
  act(() => void (tree = create(view([app('gmail', 'Gmail')], { posted: { projectId: 'project', sessionId: 'worker' } }))));
  await press('Connect Gmail');
  expect(connects[0]![2]).toEqual({ owner: 'me', sessionId: 'worker' });
});

test('with no workspace, or while it streams, the apps show without a button', () => {
  for (const options of [{ workspace: false }, { streaming: true }]) {
    const html = renderToStaticMarkup(view([app('gmail', 'Gmail')], options));
    expect(html).toContain('Gmail');
    expect(html).not.toContain('aria-label');
  }
});
