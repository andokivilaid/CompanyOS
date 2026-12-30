import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { IntlTestProvider } from '../../test-utils/intl';
import { TestUiHost } from '../../test-utils/ui-host';

const win = new Window();
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  MutationObserver: win.MutationObserver,
  KeyboardEvent: win.KeyboardEvent,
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
// Load after the DOM globals so React handles search input events.
const { createRoot } = await import('react-dom/client');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');

const { ProjectFilesProvider } = await import('../../files/project/context');
const { SidebarContext } = await import('../../primitives/sidebar-context');
const { ReviewCenter } = await import('./review-center');

const changeItem = (id: string, number: number, title: string) => ({
  id,
  kind: 'change' as const,
  title,
  agent: 'pilot',
  status: 'needs_you' as const,
  createdAt: '2026-12-01T00:00:00Z',
  risk: 'low' as const,
  detail: {
    crId: undefined,
    ready: true,
    number,
    whatChanged: [],
    verification: [],
    advanced: { headRef: 'kortix/demo', baseRef: 'main', headSha: 'abc', files: [] },
  },
});

async function mount(
  searchParams = '',
  deck?: { deckEnabled: boolean; defaultView: 'cards' | 'list' },
  merge?: Pick<NonNullable<Parameters<typeof ReviewCenter>[0]>, 'onMergeLowRisk' | 'listAllItems' | 'lowRiskReadyTotal' | 'loadMore'>,
  rail?: { pagePanel: HTMLDivElement; pageTools: HTMLDivElement },
  extraItems: unknown[] = [],
  asks: NonNullable<Parameters<typeof ReviewCenter>[0]>['sessionAsks'] = [],
) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const replaced: string[] = [];
  const router = { push() {}, prefetch() {}, back() {}, replace: (href: string) => void replaced.push(href) };
  const items = [...extraItems, changeItem('cr:one', 145, 'Make the onboarding plan'), changeItem('cr:two', 143, 'Make the risk register')];
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={qc}>
        <IntlTestProvider>
          <TestUiHost router={router} pathname="/review" searchParams={searchParams}>
            <ProjectFilesProvider value={{ projectId: 'p1', ref: '', defaultBranch: 'main' }}>
              <SidebarContext.Provider value={rail ? { ...rail, open: true } as React.ContextType<typeof SidebarContext> : null}>
                <ReviewCenter {...deck} {...merge} onAct={merge ? () => undefined : undefined} initialItems={items as never} needsYouDeck={() => <div>Questions deck</div>} sessionAsks={asks} />
              </SidebarContext.Provider>
            </ProjectFilesProvider>
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    ),
  );
  return { host, root, replaced };
}

test('the Review page opens the first item, with the view in the breadcrumb and no tabs', async () => {
  const { host, root, replaced } = await mount();
  try {
    expect(replaced.at(-1)).toBe('/review?id=cr%3Aone');
    // A real first selection must not start loading closed tools or unrelated renderers.
    expect(require.cache[require.resolve('./review-chat')]).toBeUndefined();
    expect(require.cache[require.resolve('./review-composer')]).toBeUndefined();
    expect(require.cache[require.resolve('../../files/viewer/file-preview-modal')]).toBeUndefined();
    expect(require.cache[require.resolve('../../markdown/doc-editor/markdown-doc')]).toBeUndefined();
    const crumb = host.querySelector('[data-testid="pane-crumb"]')!;
    expect(crumb.textContent).toContain('Review');
    expect(crumb.querySelector('[data-testid="review-view-menu"]')?.textContent).toBe('Needs you');
    expect(crumb.textContent).toContain('#145');
    expect(host.querySelectorAll('[role="tab"]').length).toBe(0);
    // An item is always open: no back or close control.
    expect(host.querySelector('header button[aria-label="Back"]')).toBeNull();
    expect(host.querySelector('header button[aria-label="Close"]')).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

test('a linked item the list holds stays open', async () => {
  const { host, root, replaced } = await mount('id=cr%3Atwo');
  try {
    expect(replaced.length).toBe(0);
    expect(host.querySelector('[data-testid="pane-crumb"]')?.textContent).toContain('#143');
  } finally {
    act(() => root.unmount());
  }
});

test('→ and the pill’s › open the next item; ← and ‹ the one before', async () => {
  const { host, root, replaced } = await mount('id=cr%3Aone');
  try {
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(replaced.at(-1)).toBe('/review?id=cr%3Atwo');
    const prev = host.querySelector('[data-testid="pill-prev"]') as HTMLButtonElement;
    const next = host.querySelector('[data-testid="pill-next"]') as HTMLButtonElement;
    expect(prev.getAttribute('aria-keyshortcuts')).toBe('ArrowLeft');
    expect(next.getAttribute('aria-keyshortcuts')).toBe('ArrowRight');
  } finally {
    act(() => root.unmount());
  }
});

test('Review cards on the Review page: Needs you opens on the deck, and the bar switches to the list', async () => {
  window.localStorage.removeItem('kortix.review.view');
  const { host, root, replaced } = await mount('', { deckEnabled: true, defaultView: 'cards' });
  try {
    // No item opens by itself: the deck holds the page.
    expect(replaced.length).toBe(0);
    expect(host.querySelector('[data-testid="review-swipe-card"]')?.textContent).toContain('Make the onboarding plan');
    const toggle = host.querySelector('[data-testid="review-view-toggle"]') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-label')).toBe('Show as list');
    await act(async () => toggle.click());
    // The list opens its first item again, and the choice is kept.
    expect(replaced.at(-1)).toBe('/review?id=cr%3Aone');
    expect(window.localStorage.getItem('kortix.review.view')).toBe('list');
  } finally {
    act(() => root.unmount());
    window.localStorage.removeItem('kortix.review.view');
  }
});

test('Review cards off: the bar offers no cards toggle', async () => {
  const { host, root } = await mount();
  try {
    expect(host.querySelector('[data-testid="review-view-toggle"]')).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

test('Merge all stays available above Cards and the closed list, with one confirmed batch across pages', async () => {
  for (const defaultView of ['cards', 'list'] as const) {
    window.localStorage.removeItem('kortix.review.view');
    const merged: string[] = [];
    const { host, root } = await mount('', { deckEnabled: true, defaultView }, {
      onMergeLowRisk: async (id) => { merged.push(id); },
      listAllItems: async () => ({ items: [changeItem('cr:one', 145, 'Make the onboarding plan'), changeItem('cr:three', 141, 'Write the welcome mail')] as never, complete: true }),
      lowRiskReadyTotal: 3,
    });
    try {
      const button = host.querySelector<HTMLButtonElement>('header [data-testid="review-merge-all"]');
      expect(button).toBeTruthy();
      await act(async () => button!.click());
      expect(merged).toEqual([]);
      const confirm = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Merge 2 changes');
      expect(confirm).toBeDefined();
      await act(async () => confirm!.click());
      expect(merged).toEqual(['cr:one', 'cr:three']);
    } finally {
      act(() => root.unmount());
    }
  }
});

test('Merge all in search only confirms and merges matching changes', async () => {
  const merged: string[] = [];
  const { host, root } = await mount('', undefined, {
    onMergeLowRisk: async (id) => { merged.push(id); },
    listAllItems: async () => {
      return { items: [changeItem('cr:one', 145, 'Make the onboarding plan'), changeItem('cr:two', 143, 'Make the risk register')] as never, complete: true };
    },
    lowRiskReadyTotal: 3,
  });
  try {
    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="review-peek-open"]')!;
    if (toggle.getAttribute('aria-pressed') === 'false') await act(async () => toggle.click());
    const search = host.querySelector<HTMLInputElement>('[data-testid="review-peek"] input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(search, 'onboarding');
      search.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="review-peek"]')?.textContent).not.toContain('Make the risk register');
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="review-merge-all"]')!.click());
    const confirm = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Merge 1 change');
    expect(confirm).toBeDefined();
    await act(async () => confirm!.click());
    expect(merged).toEqual(['cr:one']);
  } finally {
    act(() => root.unmount());
  }
});

test('Merge all closes without merging if no eligible changes remain', async () => {
  const merged: string[] = [];
  const { host, root } = await mount('', undefined, {
    onMergeLowRisk: async (id) => { merged.push(id); },
    listAllItems: async () => ({ items: [], complete: true }),
  });
  try {
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="review-merge-all"]')!.click());
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(merged).toEqual([]);
  } finally {
    act(() => root.unmount());
  }
});

test('the active Review sidebar owns one full list, questions included, newest first, with search, filter and Merge all in its header', async () => {
  const pagePanel = document.createElement('div');
  const pageTools = document.createElement('div');
  document.body.append(pagePanel, pageTools);
  const risky = { ...changeItem('cr:risky', 152, 'Rotate the billing keys'), risk: 'high' as const };
  const { host, root } = await mount('', { deckEnabled: false, defaultView: 'list' }, { onMergeLowRisk: async () => {} }, { pagePanel, pageTools }, [risky], [
    {
      id: 'question:q1', kind: 'question', title: 'Which format?',
      session_id: 's1', surface_session_id: 's1', session_title: null,
      request_id: 'q1', asked_at: '2026-01-01T00:00:00Z', expires_at: null,
    },
  ]);
  const rows = () => [...pagePanel.querySelectorAll('[data-row-open]')].map((row) => row.textContent ?? '');
  try {
    expect(host.querySelector('[data-testid="review-peek"]')).toBeNull();
    expect(pageTools.querySelector('input')).toBeNull();
    await act(async () => pageTools.querySelector<HTMLButtonElement>('[data-testid="review-search-open"]')!.click());
    expect(pageTools.querySelector('input')?.placeholder).toBe('Search reviews');
    expect(pageTools.querySelector('[data-testid="review-filter"]')).toBeTruthy();
    // The bar says what is open and where it stands; everything else is beside the list.
    expect(host.querySelector('[data-testid="review-view-menu"]')).toBeNull();
    await act(async () => pagePanel.querySelector<HTMLElement>('[data-row-open]')!.click());
    expect(host.querySelector('[data-testid="pane-crumb"] h1')?.textContent).toBe('Make the onboarding plan');
    expect(host.querySelector('[data-testid="review-position"]')?.textContent).toBe('1 of 4');
    // One full list: the changes and the older question under them.
    expect(rows().length).toBe(4);
    expect(rows()[0]).toContain('Make the onboarding plan');
    expect(pageTools.querySelector('[data-testid="review-merge-all"]')).toBeTruthy();
    expect(pagePanel.querySelector('[data-slot="collapsible-trigger"]')).toBeNull();
    expect(rows()[3]).toContain('Which format?');
    expect(host.querySelector('[data-testid="review-filter"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    pagePanel.remove();
    pageTools.remove();
  }
});

test('in the Review sidebar, a search reads the later pages', async () => {
  let reads = 0;
  const pagePanel = document.createElement('div');
  const pageTools = document.createElement('div');
  document.body.append(pagePanel, pageTools);
  const { root } = await mount('', { deckEnabled: false, defaultView: 'list' }, {
    onMergeLowRisk: async () => {},
    loadMore: { onLoadMore: () => { reads++; }, isLoading: false, isError: false },
  }, { pagePanel, pageTools });
  try {
    await act(async () => pageTools.querySelector<HTMLButtonElement>('[data-testid="review-search-open"]')!.click());
    const search = pageTools.querySelector<HTMLInputElement>('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(search, 'onboarding');
      search.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    expect(reads).toBeGreaterThan(0);
  } finally {
    act(() => root.unmount());
    pagePanel.remove();
    pageTools.remove();
  }
});

test('a detail opened from Cards keeps bottom navigation and respects media controls', async () => {
  window.localStorage.removeItem('kortix.review.view');
  const { host, root, replaced } = await mount('id=cr%3Aone', { deckEnabled: true, defaultView: 'cards' });
  try {
    expect(host.querySelector('[data-testid="pill-primary"]')?.textContent).toBe('Merge');
    const player = document.createElement('video');
    player.tabIndex = 0;
    host.append(player);
    player.focus();
    const before = replaced.length;
    await act(async () => {
      player.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(replaced.length).toBe(before);
    player.remove();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="pill-next"]')!.click());
    expect(replaced.at(-1)).toBe('/review?id=cr%3Atwo');
  } finally {
    act(() => root.unmount());
    window.localStorage.removeItem('kortix.review.view');
  }
});

test('an artifact keeps header navigation and sharing alongside the bottom actions', async () => {
  const output = {
    ...changeItem('clip', 1, 'Review clip'),
    kind: 'output',
    sessionId: 'session',
    detail: {
      artifactKind: 'page',
      artifactLabel: 'Clip',
      note: '',
      work: {
        revision: 1,
        files: [{ path: 'clip.mp4', ref: 'a'.repeat(40) }],
        reviewer_id: 'reviewer',
        next: 'Review clip',
        events: [],
      },
    },
  };
  const { host, root } = await mount('id=clip', undefined, undefined, undefined, [output]);
  try {
    expect(host.querySelector('header [aria-label="Previous item"]')).not.toBeNull();
    expect(host.querySelector('header [aria-label="Next item"]')).not.toBeNull();
    expect(host.querySelector('header [aria-label="More actions"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="pill-next"]')).not.toBeNull();
  } finally {
    act(() => root.unmount());
  }
});
