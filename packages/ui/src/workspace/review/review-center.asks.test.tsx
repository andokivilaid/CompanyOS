import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlTestProvider } from '../../test-utils/intl';
import { TestUiHost } from '../../test-utils/ui-host';
import type { SessionAsk } from '@kortix/sdk';
import type { ReviewItem } from './types';

const win = new Window();
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  localStorage: win.localStorage,
  MutationObserver: win.MutationObserver,
  KeyboardEvent: win.KeyboardEvent,
  CustomEvent: win.CustomEvent,
  MouseEvent: win.MouseEvent,
  PointerEvent: win.PointerEvent,
  getComputedStyle: win.getComputedStyle.bind(win),
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  HTMLElement: win.HTMLElement,
  HTMLInputElement: win.HTMLInputElement,
  HTMLTextAreaElement: win.HTMLTextAreaElement,
  Element: win.Element,
  Node: win.Node,
  ShadowRoot: win.ShadowRoot,
});
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
  value: true,
  configurable: true,
});
win.HTMLElement.prototype.getBoundingClientRect = () => new win.DOMRect(0, 0, 1200, 900);
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
  unobserve() {}
} as typeof ResizeObserver;
const { qk } = await import('@kortix/sdk/react');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { renderToStaticMarkup } = await import('react-dom/server');
const { GrantRequestsSection } = await import('../../access/grant-requests/grant-requests-section');
const { ReviewCenter } = await import('./review-center');
const { MOCK_ITEMS } = await import('./mock-data');
const ask: SessionAsk = {
  id: 'question:synthetic',
  kind: 'question',
  session_id: 'synthetic-session',
  surface_session_id: 'synthetic-session',
  session_title: 'Test session',
  request_id: 'synthetic-request',
  title: 'Which report should I prepare?',
  asked_at: '2026-11-12T00:00:00Z',
  expires_at: null,
};

const change = (id: string, title: string, over: Record<string, unknown> = {}) =>
  ({
    id,
    kind: 'change',
    title,
    agent: 'pilot',
    status: 'needs_you',
    createdAt: '2026-12-01T00:00:00Z',
    risk: 'low',
    detail: { number: 145, whatChanged: [], verification: [], advanced: { headRef: 'h', baseRef: 'main', headSha: '', files: [] } },
    ...over,
  }) as unknown as ReviewItem;

type Props = NonNullable<Parameters<typeof ReviewCenter>[0]>;

const askPane: Props['needsYouDeck'] = ({ paused, selectedAskId, onClearSelection }) => (
  <div data-testid="asks-deck" data-ask={selectedAskId ?? ''}>
    {paused ? 'paused' : 'shown'}
    <button type="button" onClick={onClearSelection}>Close the ask</button>
  </div>
);

/** The page with a router that moves the URL, as the app does. The in-page list starts open. */
async function mountPage(props: Props, start = '') {
  window.localStorage.setItem('kortix:review-list-open', '1');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const url = { current: start, go: (_: string) => {} };
  function Page() {
    const [search, setSearch] = React.useState(start);
    const router = React.useMemo(() => {
      const go = (href: string) => {
        const next = href.split('?')[1] ?? '';
        url.current = next;
        setSearch(next);
      };
      url.go = go;
      return { push: go, replace: go, prefetch() {}, back() {} };
    }, []);
    return (
      <TestUiHost router={router} pathname="/review" searchParams={search}>
        <ReviewCenter needsYouDeck={askPane} {...props} />
      </TestUiHost>
    );
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <IntlTestProvider>
          <Page />
        </IntlTestProvider>
      </QueryClientProvider>,
    ),
  );
  return {
    host,
    url,
    row: (title: string) => {
      const row = [...host.querySelectorAll<HTMLElement>('[data-row-open]')].find((node) => node.textContent?.includes(title));
      if (!row) throw new Error(`Missing row ${title}`);
      return row;
    },
    titles: () => [...host.querySelectorAll('[data-row-open]')].map((node) => node.textContent ?? ''),
    deck: () => host.querySelector('[data-testid="asks-deck"]'),
    unmount: () => {
      act(() => root.unmount());
      host.remove();
      window.localStorage.clear();
    },
  };
}

test('a question is in the same list as the changes, newest first, and opens its card in the pane', async () => {
  const page = await mountPage({ initialItems: [change('cr:one', 'Make the plan')], sessionAsks: [ask] });
  try {
    expect(page.titles()).toHaveLength(2);
    expect(page.titles()[0]).toContain('Make the plan');
    expect(page.titles()[1]).toContain(ask.title);
    expect(page.titles()[1]).toContain('Test session');
    expect(page.deck()?.textContent).toStartWith('paused');
    await act(async () => page.row(ask.title).click());
    expect(new URLSearchParams(page.url.current).get('id')).toBe(ask.id);
    expect(page.deck()?.getAttribute('data-ask')).toBe(ask.id);
    expect(page.deck()?.textContent).toStartWith('shown');
    // Answered: the pane moves on to what is left, and the card stays mounted for its Undo.
    await act(async () => page.deck()!.querySelector('button')!.click());
    expect(new URLSearchParams(page.url.current).get('id')).toBe('cr:one');
    expect(page.deck()?.textContent).toStartWith('paused');
  } finally {
    page.unmount();
  }
});

test('open asks do not hide pagination for review items', async () => {
  let loaded = false;
  const page = await mountPage({
    initialItems: [],
    sessionAsks: [ask],
    loadMore: { onLoadMore: () => { loaded = true; }, isLoading: false, isError: false },
  });
  try {
    const loadMore = [...page.host.querySelectorAll('button')].find((button) => button.textContent?.includes('Load more'));
    await act(async () => loadMore!.click());
    expect(loaded).toBe(true);
  } finally {
    page.unmount();
  }
});

test('an access request no session carries is a row, and opens in the pane', async () => {
  const page = await mountPage({
    initialItems: [],
    sessionAsks: [],
    accessRequests: [{ id: 'request:r1', title: 'Avery asks for App sales', agent: null, askedAt: '2026-12-01T00:00:00Z' }],
    renderAccessRequest: (id) => <div data-testid="access-request">{id}</div>,
  });
  try {
    expect(page.host.querySelector('[data-testid="review-request-row"]')?.textContent).toContain('Avery asks for App sales');
    expect(page.host.querySelector('[data-testid="access-request"]')?.textContent).toBe('request:r1');
  } finally {
    page.unmount();
  }
});

const press = (key: string) =>
  act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });

test('an open ask takes only the keys it uses: digits switch lists over a permission, not over a question', async () => {
  const permission = { ...ask, id: 'permission:synthetic', kind: 'permission', title: 'Run the build?' } as SessionAsk;
  for (const [open, segments] of [[ask, []], [permission, ['waiting']]] as const) {
    const asked: string[] = [];
    const page = await mountPage(
      { initialItems: [], sessionAsks: [open], segment: 'needs_you', onSegmentChange: (next) => asked.push(next) },
      new URLSearchParams({ id: open.id }).toString(),
    );
    try {
      await press('2');
      expect(asked).toEqual([...segments]);
    } finally {
      page.unmount();
    }
  }
});

test('? opens the shortcuts, except while somebody types a question', async () => {
  const page = await mountPage({ initialItems: [], sessionAsks: [] }, '');
  const field = document.createElement('textarea');
  document.body.append(field);
  const key = async () => {
    const event = new KeyboardEvent('keydown', { key: '?', bubbles: true, cancelable: true });
    await act(async () => { (document.activeElement ?? document.body).dispatchEvent(event); });
    return event.defaultPrevented;
  };
  try {
    field.focus();
    expect(await key()).toBe(false);
    field.blur();
    expect(await key()).toBe(true);
  } finally {
    field.remove();
    page.unmount();
  }
});

test('with an ask open, select mode still answers x', async () => {
  const outputs = MOCK_ITEMS.filter((item) => item.kind === 'output' && item.status === 'needs_you').slice(0, 1);
  const items = [outputs[0], { ...outputs[0], id: 'second-output', title: 'Second output' }] as ReviewItem[];
  const page = await mountPage({ initialItems: items, sessionAsks: [ask] }, new URLSearchParams({ id: ask.id }).toString());
  const checked = () => page.host.querySelectorAll('[role="option"][aria-selected="true"]').length;
  try {
    const box = page.host.querySelector<HTMLElement>('[data-item-id="second-output"] [role="checkbox"]')!;
    await act(async () => box.click());
    expect(checked()).toBe(1);
    await press('x');
    expect(checked()).toBe(0);
  } finally {
    page.unmount();
  }
});

test('closing and opening the list keeps the open item mounted, with what was typed', async () => {
  const page = await mountPage({ initialItems: [change('cr:one', 'Make the plan')], sessionAsks: [ask] }, new URLSearchParams({ id: ask.id }).toString());
  try {
    const deck = page.deck();
    for (const listShown of [false, true]) {
      await act(async () => page.host.querySelector<HTMLElement>('[data-testid="review-peek-open"]')!.click());
      expect(page.titles().length > 0).toBe(listShown);
      expect(page.deck() === deck).toBe(true);
    }
  } finally {
    page.unmount();
  }
});

async function openMenu(trigger: HTMLElement) {
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    trigger.click();
  });
}

test('the one filter menu narrows the list by agent and by session', async () => {
  const page = await mountPage({
    initialItems: [
      change('cr:one', 'Make the plan', { sessionId: 's1' }),
      change('cr:two', 'Write the report', { agent: 'finance', sessionId: 's2' }),
    ],
    sessionAsks: [ask],
    sessionLabels: { s1: 'Planning', s2: 'Month end' },
  });
  try {
    await openMenu(page.host.querySelector<HTMLElement>('[data-testid="review-filter"]')!);
    expect(document.querySelector('[data-testid="review-filter-session"]')).not.toBeNull();
    const sub = document.querySelector<HTMLElement>('[data-testid="review-filter-agent"]')!;
    await act(async () => { sub.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); });
    await act(async () => document.querySelector<HTMLElement>('[data-filter-choice="agent:finance"]')!.click());
    expect(page.titles()).toHaveLength(1);
    expect(page.titles()[0]).toContain('Write the report');
  } finally {
    page.unmount();
  }
});

test('grouped by agent, each agent heads its own rows', async () => {
  window.localStorage.setItem('kortix.review.group', 'agent');
  const page = await mountPage({
    initialItems: [change('cr:one', 'Make the plan'), change('cr:two', 'Write the report', { agent: 'finance' })],
    sessionAsks: [ask],
  });
  try {
    const groups = [...page.host.querySelectorAll('[data-testid="review-group"]')].map((el) => el.getAttribute('aria-label'));
    expect(groups).toHaveLength(3);
    expect(groups).toContain('Finance');
    expect(groups).toContain('No agent');
    // The heading folds its group, says how many it hides, and the fold is kept.
    const section = () => page.host.querySelector('[data-testid="review-group"][aria-label="Finance"]')!;
    const fold = () => section().querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    expect(fold().getAttribute('aria-expanded')).toBe('true');
    await act(async () => fold().click());
    expect(section().querySelectorAll('[data-row-open]')).toHaveLength(0);
    expect(fold().textContent).toBe('Finance1');
    expect(window.localStorage.getItem('kortix.review.folded')).toBe('["agent:finance"]');
    await act(async () => fold().click());
    expect(section().querySelectorAll('[data-row-open]')).toHaveLength(1);
  } finally {
    page.unmount();
  }
});

test('a store that did not answer reads as an incomplete list, never as nothing waiting', async () => {
  let retried = 0;
  const page = await mountPage({ initialItems: [], sessionAsks: [], incomplete: true, onRefresh: () => { retried += 1; } });
  try {
    expect(page.host.textContent).toContain('This list is incomplete');
    expect(page.host.textContent).not.toContain('Nothing needs you');
    const retry = [...page.host.querySelectorAll('button')].find((button) => button.textContent === 'Retry')!;
    await act(async () => retry.click());
    expect(retried).toBe(1);
  } finally {
    page.unmount();
  }
});

test('in the swipe view, Questions holds the asks beside the review cards', async () => {
  const page = await mountPage({ initialItems: [change('cr:one', 'Make the plan')], sessionAsks: [ask], deckEnabled: true, defaultView: 'cards' });
  const pick = async (label: string) => {
    const tab = [...page.host.querySelectorAll('[role="tab"]')].find((node) => node.textContent?.startsWith(label));
    if (!tab) throw new Error(`Missing tab ${label}`);
    // Tabs activate on mousedown.
    await act(async () => { tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })); });
  };
  try {
    expect(page.deck()?.textContent).toStartWith('paused');
    // Each tab counts what it holds.
    expect([...page.host.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual(['Reviews1', 'Questions1']);
    await pick('Questions');
    expect(page.deck()?.textContent).toStartWith('shown');
    await pick('Reviews');
    expect(page.deck()?.textContent).toStartWith('paused');
    // A link to a question opens that question over the cards.
    await act(async () => page.url.go(`/review?${new URLSearchParams({ id: ask.id })}`));
    expect(page.deck()?.getAttribute('data-ask')).toBe(ask.id);
    expect(page.deck()?.textContent).toStartWith('shown');
  } finally {
    page.unmount();
  }
});

test('a connector approval opened in Review copies its own Review link', async () => {
  // A connector call (`call:<execution id>`) opens the approval pane.
  const mock = MOCK_ITEMS.find((item) => item.kind === 'approval' && item.status === 'needs_you')!;
  const approval = { ...mock, id: 'call:synthetic-execution' };
  const copied: string[] = [];
  Object.defineProperty(window.navigator, 'clipboard', {
    value: { writeText: async (text: string) => void copied.push(text) },
    configurable: true,
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <IntlTestProvider>
            <TestUiHost pathname="/workspaces/w/review" searchParams={new URLSearchParams({ id: approval.id }).toString()}>
              <ReviewCenter initialItems={[approval]} sessionAsks={[]} />
            </TestUiHost>
          </IntlTestProvider>
        </QueryClientProvider>,
      ),
    );
    const copy = document.querySelector<HTMLButtonElement>('button[aria-label="Copy approval link"]');
    if (!copy) throw new Error('Missing copy link');
    await act(async () => copy.click());
    expect(copied).toEqual([`${window.location.origin}/workspaces/w/review?${new URLSearchParams({ id: approval.id })}`]);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

function renderRequests(viewerId: string, request: Record<string, unknown> = {}) {
  const client = new QueryClient();
  client.setQueryData(qk.project.grantRequests('workspace'), {
    requests: [{
      request_id: 'request',
      requester_type: 'user',
      requester_user_id: 'alice',
      resource_type: 'app',
      resource_id: 'sales',
      status: 'open',
      asked_at: new Date().toISOString(),
      session_id: null,
      ...request,
    }],
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlTestProvider>
        <TestUiHost viewerId={viewerId}>
          <GrantRequestsSection workspaceId="workspace" sessionlessOnly />
        </TestUiHost>
      </IntlTestProvider>
    </QueryClientProvider>,
  );
}

test('Review shows the requester a waiting status and a different reviewer the decision controls', () => {
  const own = renderRequests('alice');
  expect(own).toContain('You · App sales');
  expect(own).toContain('Waiting for a decision');
  expect(own).not.toContain('<button');
  const other = renderRequests('bob');
  expect(other).toContain('Approve');
  expect(other).toContain('Deny');
});

test('a session request names who asks and the session, not their ids', () => {
  const session = { resource_type: 'session', resource_id: '0b7c', requester_name: 'Avery Example', resource_name: 'Quarterly plan' };
  const shown = renderRequests('bob', session);
  expect(shown).toContain('Avery Example asks for Session Quarterly plan');
  // An older server sends no names.
  expect(renderRequests('bob', { ...session, requester_name: undefined, resource_name: undefined })).toContain('A member asks for Session 0b7c');
});
