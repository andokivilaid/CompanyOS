import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IntlTestProvider } from '../../test-utils/intl';
import { TestUiHost } from '../../test-utils/ui-host';
import type { ReviewItem } from './types';

const win = new Window();
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  localStorage: win.localStorage,
  PointerEvent: win.PointerEvent,
  Event: win.Event,
  CustomEvent: win.CustomEvent,
  MutationObserver: win.MutationObserver,
  KeyboardEvent: win.KeyboardEvent,
  getComputedStyle: win.getComputedStyle.bind(win),
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  HTMLElement: win.HTMLElement,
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
const { ReviewCenter } = await import('./review-center');

const change = (n: number, risk: ReviewItem['risk'], extra: Record<string, unknown> = {}): ReviewItem =>
  ({
    id: `cr:cr-${n}`,
    kind: 'change',
    status: 'needs_you',
    risk,
    title: `Change ${n}`,
    summary: '',
    agent: '',
    project: 'Synthetic',
    createdAt: '2026-01-01T00:00:00Z',
    detail: {
      crId: `cr-${n}`,
      number: n,
      whatChanged: [],
      impact: '',
      verification: [],
      requestedChanges: [],
      advanced: { headRef: 'h', baseRef: 'main', headSha: '', baseSha: '', additions: 3, deletions: 1, files: [], mergeMode: 'merge' },
      ...extra,
    },
  }) as unknown as ReviewItem;

type Props = NonNullable<Parameters<typeof ReviewCenter>[0]>;

const work = (id: string, title: string, extra: Record<string, unknown> = {}): ReviewItem =>
  ({
    id,
    kind: 'output',
    status: 'needs_you',
    risk: 'none',
    title,
    summary: '',
    agent: 'pilot',
    project: 'Synthetic',
    createdAt: '2026-01-01T00:00:00Z',
    secondaryAction: 'x',
    detail: { artifactKind: 'page', artifactLabel: '', note: '', ...extra },
  }) as unknown as ReviewItem;

/** The live page with its in-page list open. */
async function mount(items: ReviewItem[], props: Partial<Props> = {}) {
  window.localStorage.setItem('kortix:review-list-open', '1');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <IntlTestProvider>
          <TestUiHost>
            <ReviewCenter initialItems={items} onAct={() => undefined} {...props} />
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    ),
  );
  return { host, unmount: () => { act(() => root.unmount()); host.remove(); window.localStorage.clear(); } };
}

const button = (label: string, within: ParentNode = document) => {
  const hit = [...within.querySelectorAll('button')].filter((b) => b.textContent?.trim() === label).at(-1);
  if (!hit) throw new Error(`Missing button ${label}`);
  return hit;
};
const click = (el: HTMLElement) => act(async () => el.click());

async function pageMenu(host: HTMLElement, row: string) {
  // The open change's own menu carries the page's rows; else the page has its own.
  const trigger = host.querySelector<HTMLElement>('[data-testid="change-overflow"], [data-testid="review-page-menu"]')!;
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    trigger.click();
  });
  const item = document.querySelector<HTMLElement>(`[data-testid="${row}"]`);
  if (!item) throw new Error(`Missing menu row ${row}`);
  await click(item);
}

test('Merge all shows the titles it will merge, and only ready low-risk ones', async () => {
  const merged: string[] = [];
  const { host, unmount } = await mount(
    [
      change(1, 'medium', { ready: true, riskReasons: [] }),
      change(2, 'low', { ready: true, riskReasons: [] }),
      change(3, 'low', { ready: false, blocked: { code: 'conflict', count: 2 }, riskReasons: [] }),
    ],
    { onMergeLowRisk: async (id) => void merged.push(id) },
  );
  try {
    await click(button('Merge all', host));
    const dialog = document.querySelector('[role="alertdialog"], [role="dialog"]')!;
    expect(dialog.textContent).toContain('Change 2');
    expect(dialog.textContent).not.toContain('Change 1');
    expect(dialog.textContent).not.toContain('Change 3');
    expect(merged).toEqual([]);
    await click(button('Merge 1 change'));
    expect(merged).toEqual(['cr:cr-2']);
  } finally {
    unmount();
  }
});

test("one agent's low-risk changes merge from its group, and no other agent's", async () => {
  window.localStorage.setItem('kortix.review.group', 'agent');
  const merged: string[] = [];
  const by = (n: number, agent: string) => ({ ...change(n, 'low', { ready: true, riskReasons: [] }), agent }) as ReviewItem;
  const { host, unmount } = await mount([by(1, 'pilot'), by(2, 'scout'), by(3, 'pilot')], {
    onMergeLowRisk: async (id) => void merged.push(id),
  });
  try {
    const merges = [...host.querySelectorAll<HTMLElement>('[data-testid="review-group-merge"]')];
    expect(merges).toHaveLength(2);
    const pilot = merges.find((el) => el.getAttribute('aria-label')?.includes('Pilot'))!;
    await click(pilot);
    const dialog = document.querySelector('[role="alertdialog"], [role="dialog"]')!;
    expect(dialog.textContent).toContain('All from Pilot.');
    expect(dialog.textContent).not.toContain('Change 2');
    await click(button('Merge 2 changes'));
    expect(merged.sort()).toEqual(['cr:cr-1', 'cr:cr-3']);
  } finally {
    unmount();
  }
});

test('no Merge all without a merge path or with no clean low-risk change', async () => {
  const a = await mount([change(2, 'low', { ready: true, riskReasons: [] })]);
  expect(a.host.querySelector('[data-testid="review-merge-all"]')).toBeNull();
  a.unmount();
  const b = await mount([change(1, 'medium', { ready: true, riskReasons: [] })], { onMergeLowRisk: async () => undefined });
  expect(b.host.querySelector('[data-testid="review-merge-all"]')).toBeNull();
  b.unmount();
});

test('Merge all keeps a refused change in the list with its reason in plain words', async () => {
  const refusal = Object.assign(new Error('fatal: base moved, push rejected'), {
    status: 409,
    code: 'CR_HEAD_MOVED',
    data: { code: 'CR_HEAD_MOVED' },
  });
  const { host, unmount } = await mount(
    [change(2, 'low', { ready: true, riskReasons: [] }), change(4, 'low', { ready: true, riskReasons: [] })],
    { onMergeLowRisk: async (id) => { if (id === 'cr:cr-4') throw refusal; } },
  );
  try {
    await click(button('Merge all', host));
    await click(button('Merge 2 changes'));
    expect(host.textContent).toContain('The agent updated this change after you opened it.');
    expect(host.textContent).not.toContain('fatal');
  } finally {
    unmount();
  }
});

test('selected changes show the bar; Dismiss asks once, then closes each', async () => {
  const closed: string[] = [];
  let refreshed = 0;
  const { host, unmount } = await mount([change(1, 'medium'), change(2, 'high')], {
    onCloseChange: async (id) => void closed.push(id),
    onBulkChangesDone: () => { refreshed += 1; },
  });
  try {
    expect(host.querySelector('[data-testid="review-selection-bar"]')).toBeNull();
    await pageMenu(host, 'review-menu-select');
    const bar = host.querySelector<HTMLElement>('[data-testid="review-selection-bar"]')!;
    expect(bar).not.toBeNull();
    for (const row of host.querySelectorAll<HTMLElement>('[role="option"]')) await click(row.querySelector<HTMLElement>('[data-row-open]') ?? row);
    await click(button('Dismiss', bar));
    expect(closed).toEqual([]);
    await click(button('Dismiss 2'));
    expect(closed.sort()).toEqual(['cr:cr-1', 'cr:cr-2']);
    expect(refreshed).toBe(1);
  } finally {
    unmount();
  }
});

test('Stop ends a running dismiss after the change in flight, and says what is left', async () => {
  const closed: string[] = [];
  let release = () => {};
  const { host, unmount } = await mount([change(1, 'medium'), change(2, 'medium'), change(3, 'medium')], {
    onCloseChange: (id) => new Promise<void>((resolve) => { closed.push(id); release = resolve; }),
  });
  try {
    await pageMenu(host, 'review-menu-dismiss-old');
    await click(button('Dismiss 3 changes'));
    expect(host.querySelector('[data-testid="review-run"]')?.textContent).toContain('0 of 3');
    await click(button('Stop', host));
    await act(async () => release());
    expect(closed).toHaveLength(1);
    expect(host.querySelector('[data-testid="review-run"]')).toBeNull();
  } finally {
    unmount();
  }
});

test('an output with versions has no checkbox: a bulk approval of it would be refused', async () => {
  const { host, unmount } = await mount([
    work('plain', 'Plain output'),
    work('versioned', 'Versioned output', {
      work: { revision: 1, files: [{ path: 'a.mp4', ref: 'a'.repeat(40) }], reviewer_id: 'r', next: '', events: [] },
    }),
  ], { onBulkAct: async () => [] });
  try {
    const row = (title: string) => [...host.querySelectorAll('li')].find((li) => li.textContent?.includes(title))!;
    expect(row('Plain output').querySelector('[role="checkbox"]')).not.toBeNull();
    expect(row('Versioned output').querySelector('[role="checkbox"]')).toBeNull();
  } finally {
    unmount();
  }
});

test('a change row is its title, agent and time: no files, icons of files or status circle', async () => {
  const { host, unmount } = await mount([change(5, 'low', { riskReasons: [], whatChanged: ['people/plan.docx: Plan'] })]);
  try {
    const row = [...host.querySelectorAll('li')].find((li) => li.textContent?.includes('Change 5'))!;
    expect(row.querySelector('svg[data-file-kind]')).toBeNull();
    expect(row.querySelector('[aria-label="Needs you"]')).toBeNull();
    expect(row.textContent).not.toContain('plan.docx');
    expect(row.textContent).toMatch(/\d+[dhm]/);
  } finally {
    unmount();
  }
});
