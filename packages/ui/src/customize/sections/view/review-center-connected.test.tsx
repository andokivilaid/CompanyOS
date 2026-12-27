/**
 * A `?id=request:…` link names an access request. The requests load on their
 * own read: until it settles, the page must not open the first row instead.
 * Runs the real page and hooks against `happy-dom`; only the network is fake.
 */
import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { SessionAsk } from '@kortix/sdk';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const win = new Window({ width: 1440, height: 900, url: 'http://localhost/review' });
const globals = globalThis as Record<string, unknown>;
for (const key of ['window', 'document', 'navigator', 'location', 'history', 'localStorage', 'customElements']) {
  globals[key] = key === 'window' ? win : Reflect.get(win, key);
}
globals.getComputedStyle = win.getComputedStyle.bind(win);
globals.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}
for (const key of ['Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent']) {
  globals[key] = Reflect.get(win, key);
}

const { configureKortix } = await import('@kortix/sdk');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { ProjectFilesProvider } = await import('../../../files/project/context');
const { IntlTestProvider } = await import('../../../test-utils/intl');
const { TestUiHost } = await import('../../../test-utils/ui-host');
const { ReviewCenterConnected } = await import('./review-center-connected');

let items = true;
let cards = false;
let asks: SessionAsk[] = [];
let answerRequests: (response: Response) => void = () => {};
configureKortix({
  backendUrl: 'http://api.example.test/v1',
  getToken: async () => 'synthetic',
  fetch: async (input) => {
    const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
    if (path.endsWith('/workspaces/p1')) return Response.json({ project_id: 'p1', experimental: { review_swipe: cards } });
    if (path.endsWith('/review/items') && !items) return Response.json({ review_items: [], next_cursor: null });
    if (path.endsWith('/review/items')) {
      return Response.json({
        review_items: [{
          review_item_id: 'first-row', project_id: 'p1', kind: 'output', status: 'needs_you', risk: 'none',
          title: 'First row', agent_name: 'pilot', source: 'web', metadata: {}, detail: {}, origin_session_id: null,
          created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
        }],
        next_cursor: null,
      });
    }
    if (path.endsWith('/grant-requests')) return new Promise<Response>((resolve) => { answerRequests = resolve; });
    if (path.endsWith('/needs-you')) {
      return Response.json({
        items: [
          { id: 'ask:grant:r1', kind: 'grant', title: 'Access request', detail: null, session_id: null, agent_name: null, bot_id: null, href: '/review?id=request:r1', created_at: '2026-12-01T00:00:00Z', resolved_at: null },
        ],
        total: 1, review_total: 1, resolved_today: [], by_bot: {},
      });
    }
    if (path.endsWith('/asks')) return Response.json({ asks, total: asks.length });
    if (path.endsWith('/sessions')) return Response.json([]);
    return Response.json({});
  },
});

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

const oneRequest = () => Response.json({ requests: [{
  request_id: 'r1', requester_type: 'user', requester_user_id: 'alice', requester_name: 'Avery Example',
  resource_type: 'app', resource_id: 'sales', status: 'open', asked_at: '2026-12-01T00:00:00Z', session_id: null,
}] });

test.each([
  ['loaded', oneRequest, 'request:r1'],
  ['failed', () => Response.json({ error: 'Refused' }, { status: 403 }), 'first-row'],
] as const)('a link to an access request waits for the requests (%s)', async (_name, answer, opened) => {
  const url: { id: string | null } = { id: 'request:r1' };
  function Page() {
    const [search, setSearch] = React.useState('id=request:r1');
    const router = React.useMemo(() => {
      const go = (href: string) => {
        const next = href.split('?')[1] ?? '';
        url.id = new URLSearchParams(next).get('id');
        setSearch(next);
      };
      return { push: go, replace: go, prefetch() {}, back() {} };
    }, []);
    return (
      <TestUiHost router={router} pathname="/review" searchParams={search}>
        <ProjectFilesProvider value={{ projectId: 'p1', ref: 'main', defaultBranch: 'main' }}>
          <ReviewCenterConnected projectName="Synthetic" />
        </ProjectFilesProvider>
      </TestUiHost>
    );
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  try {
    await act(async () => root.render(
      <QueryClientProvider client={client}><IntlTestProvider><Page /></IntlTestProvider></QueryClientProvider>,
    ));
    await settle();
    expect(url.id).toBe('request:r1');
    answerRequests(answer());
    await settle();
    expect(url.id).toBe(opened);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
  }
});

test('Cards with only an access request open shows that request, not a blank page', async () => {
  items = false;
  cards = true;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  try {
    await act(async () => root.render(
      <QueryClientProvider client={client}><IntlTestProvider>
        <TestUiHost pathname="/review" searchParams="">
          <ProjectFilesProvider value={{ projectId: 'p1', ref: 'main', defaultBranch: 'main' }}>
            <ReviewCenterConnected projectName="Synthetic" />
          </ProjectFilesProvider>
        </TestUiHost>
      </IntlTestProvider></QueryClientProvider>,
    ));
    await settle();
    answerRequests(oneRequest());
    await settle();
    await settle();
    expect(host.querySelector('[data-testid="review-ask-pane"]')?.textContent).toContain('Avery Example');
  } finally {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
  }
});

test.each([['Newer', 'Older'], ['Older', 'Newer']])("the %s ask's Review link opens that ask, never the other one that waits", async (linked, other) => {
  const ask = (name: string, asked_at: string): SessionAsk => ({
    id: `question:${name}`, kind: 'question', session_id: 's1', surface_session_id: 's1', session_title: 'Test session',
    request_id: name, title: `${name} question`, asked_at, expires_at: null,
    question: { questions: [{ question: `${name} question`, header: name, options: [{ label: 'Yes', description: '' }] }] },
  });
  asks = [ask('Newer', '2026-12-02T00:00:00Z'), ask('Older', '2026-12-01T00:00:00Z')];
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  try {
    await act(async () => root.render(
      <QueryClientProvider client={client}><IntlTestProvider>
        <TestUiHost pathname="/review" searchParams={`id=question%3A${linked}`}>
          <ProjectFilesProvider value={{ projectId: 'p1', ref: 'main', defaultBranch: 'main' }}>
            <ReviewCenterConnected projectName="Synthetic" />
          </ProjectFilesProvider>
        </TestUiHost>
      </IntlTestProvider></QueryClientProvider>,
    ));
    await settle();
    await settle();
    const card = host.querySelector('[data-testid="review-ask-pane"]')?.textContent;
    expect(card).toContain(`${linked} question`);
    expect(card).not.toContain(`${other} question`);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
  }
});
