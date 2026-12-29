import { afterEach, expect, jest, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import type { ReviewVerdict } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ProjectFilesProvider } from '../../files/project/context';
import { changeRequestKeys } from '../../files/project/hooks/use-change-requests';
import { fileContentKeys } from '../../files/project/hooks/use-file-content';
import { IntlTestProvider } from '../../test-utils/intl';
import { TestUiHost } from '../../test-utils/ui-host';
import type { ReviewItem } from './types';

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
  Element: win.Element,
  Node: win.Node,
  ShadowRoot: win.ShadowRoot,
});
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const globals = globalThis as Record<string, unknown>;
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}
for (const key of ['Event', 'KeyboardEvent', 'MouseEvent', 'PointerEvent']) globals[key] = Reflect.get(win, key);
// After the globals: react-dom decides at load whether the DOM has `input` events.
const { createRoot } = await import('react-dom/client');
const { ReviewSwipeDeck } = await import('./review-swipe-deck');

const base = {
  summary: 'Synthetic summary',
  risk: 'low',
  status: 'needs_you',
  source: 'agent',
  agent: 'Agent',
  createdAt: '2026-11-20T00:00:00Z',
  project: 'Synthetic project',
  actor: { name: 'Agent', initials: 'A' },
  primaryAction: 'Approve',
} as const;

const change = {
  ...base,
  id: 'cr:synthetic-1',
  kind: 'change',
  title: 'Add the pricing table',
  detail: {
    number: 7,
    riskReasons: [],
    whatChanged: ['Adds a table'],
    impact: '',
    verification: [],
    advanced: { headRef: 'h', baseRef: 'b', headSha: '1', baseSha: '0', additions: 12, deletions: 3, files: [] },
  },
} as unknown as ReviewItem;

const decision = {
  ...base,
  id: 'synthetic-decision',
  kind: 'decision',
  title: 'Pick a region',
  detail: { question: 'Which region?', options: [{ id: 'eu', label: 'EU' }] },
} as unknown as ReviewItem;

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  jest.useRealTimers();
});

function mount(
  items: ReviewItem[],
  onDecide: (
    item: ReviewItem,
    verdict: ReviewVerdict,
    feedback?: string,
    reviewed?: { expectedRevision: number | undefined },
  ) => void,
  options: { client?: QueryClient; projectId?: string; onOpen?: (item: ReviewItem) => void } = {},
) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const client = options.client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const deck = <ReviewSwipeDeck items={items} allows={() => true} onDecide={onDecide} onOpen={options.onOpen ?? (() => {})} />;
  act(() =>
    root!.render(
      <QueryClientProvider client={client}>
        <IntlTestProvider>
          <TestUiHost>
            {options.projectId ? (
              <ProjectFilesProvider value={{ projectId: options.projectId, ref: 'main' }}>{deck}</ProjectFilesProvider>
            ) : (
              deck
            )}
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    ),
  );
  return host;
}

/** Where the diff below says its held files are. */
const FILES_REF = 'held:synthetic-1:0a1b';

/** A client whose cache holds the diff of `cr:synthetic-1` read with `revision` (the record first). */
function pairedAt(revision: number, path = 'agents/scout.yaml') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const diff = {
    cr_id: 'synthetic-1',
    base_ref: 'main',
    head_ref: 'held:person',
    base_sha: 'vc_base1',
    head_sha: '',
    files_ref: FILES_REF,
    merge_base: 'vc_base1',
    files: [{ path, status: 'modified', additions: 1, deletions: 1 }],
    files_changed: 1,
    additions: 1,
    deletions: 1,
    patch: '+description: synthetic\n',
  };
  client.setQueryData(changeRequestKeys.diff('p1', 'synthetic-1'), { diff, revision });
  return client;
}

const button = (host: HTMLElement, label: string) =>
  host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`) ??
  [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label) ??
  null;

test('Merge on a change sends approve after the Undo window, not before', () => {
  jest.useFakeTimers();
  const decided: [string, ReviewVerdict][] = [];
  const host = mount([change], (item, verdict) => decided.push([item.id, verdict]));
  expect(host.querySelector('[data-testid="review-swipe-card"]')?.textContent).toContain('Add the pricing table');

  act(() => button(host, 'Merge')!.click());
  act(() => jest.advanceTimersByTime(4_000));
  expect(decided).toEqual([]);
  act(() => jest.advanceTimersByTime(2_000));
  expect(decided).toEqual([['cr:synthetic-1', 'approve']]);
});

test('Merge on a high-risk card opens the change, so its Merge confirms; nothing is sent', () => {
  jest.useFakeTimers();
  const decided: string[] = [];
  const opened: string[] = [];
  const high = { ...change, risk: 'high' } as unknown as ReviewItem;
  const host = mount([high], (item) => decided.push(item.id), { onOpen: (item) => opened.push(item.id) });
  act(() => button(host, 'Merge')!.click());
  act(() => jest.advanceTimersByTime(10_000));
  expect(opened).toEqual(['cr:synthetic-1']);
  expect(decided).toEqual([]);
  expect(host.querySelector('[data-testid="review-swipe-card"]')?.textContent).toContain('Add the pricing table');
});

test('Approve on a connector approval card opens its pane, which shows every parameter; nothing is sent', () => {
  jest.useFakeTimers();
  const decided: string[] = [];
  const opened: string[] = [];
  const approval = { ...base, id: 'ap:synthetic-1', kind: 'approval', title: 'Send the weekly email', detail: { actions: [] } } as unknown as ReviewItem;
  const host = mount([approval], (item) => decided.push(item.id), { onOpen: (item) => opened.push(item.id) });
  act(() => button(host, 'Approve')!.click());
  act(() => jest.advanceTimersByTime(10_000));
  expect(opened).toEqual(['ap:synthetic-1']);
  expect(decided).toEqual([]);
});

test('Send back on a change asks what should change, then sends it with the note', async () => {
  jest.useFakeTimers();
  const decided: [ReviewVerdict, string | undefined][] = [];
  const host = mount([change], (_item, verdict, feedback) => decided.push([verdict, feedback]));
  act(() => button(host, 'Send back')!.click());
  const box = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="What should change?"]');
  expect(box).not.toBeNull();
  expect(button(host, 'Send to agent')?.disabled).toBe(true);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(box, 'Make the title shorter');
    box!.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event);
  });
  expect(button(host, 'Send to agent')?.disabled).toBe(false);
  act(() => button(host, 'Send to agent')!.click());
  act(() => jest.advanceTimersByTime(6_000));
  expect(decided).toEqual([['changes', 'Make the title shorter']]);
});

test('a decision offers no swipe verdict: both verdict buttons are disabled and say why', () => {
  const host = mount([decision], () => {});
  const verdicts = host.querySelectorAll<HTMLButtonElement>('button[aria-label="Open it to choose an answer"]');
  expect(verdicts.length).toBe(2);
  expect([...verdicts].every((b) => b.disabled)).toBe(true);
});

test('an empty deck says the viewer is caught up', () => {
  const host = mount([], () => {});
  expect(host.textContent).toContain('You are all caught up');
});

test('leaving the page while the card flies off still sends its verdict', () => {
  jest.useFakeTimers();
  const decided: ReviewVerdict[] = [];
  const host = mount([change], (_item, verdict) => decided.push(verdict));
  act(() => button(host, 'Merge')!.click());
  act(() => jest.advanceTimersByTime(50));
  act(() => root?.unmount());
  root = null;
  expect(decided).toEqual(['approve']);
});

// Drive-style Access Plan A6.9: a swipe accepts a suggestion at the revision
// of the summary the card shows (files, +/−), captured at the swipe: a read
// in the Undo window does not move it.
test('a change card shows no file or line counts, and Merge sends the revision of the diff it read', () => {
  jest.useFakeTimers();
  const decided: unknown[][] = [];
  const host = mount([change], (item, verdict, feedback, reviewed) => decided.push([item.id, verdict, feedback, reviewed]), {
    client: pairedAt(4),
    projectId: 'p1',
  });
  const card = host.querySelector('[data-testid="review-swipe-card"]')?.textContent ?? '';
  expect(card).not.toContain('1 file');
  expect(card).not.toContain('+1');
  expect(card).not.toContain('main');

  act(() => button(host, 'Merge')!.click());
  act(() => jest.advanceTimersByTime(6_000));
  expect(decided).toEqual([['cr:synthetic-1', 'approve', undefined, { expectedRevision: 4 }]]);
});

test('a read of the diff during the Undo window does not move the revision the swipe captured', () => {
  jest.useFakeTimers();
  const client = pairedAt(4);
  const decided: unknown[] = [];
  mount([change], (_item, _verdict, _feedback, reviewed) => decided.push(reviewed), { client, projectId: 'p1' });
  const host = document.body.lastElementChild as HTMLElement;

  act(() => button(host, 'Merge')!.click());
  act(() => jest.advanceTimersByTime(1_000));
  act(() => {
    const read = client.getQueryData<{ diff: unknown; revision: number }>(changeRequestKeys.diff('p1', 'synthetic-1'));
    client.setQueryData(changeRequestKeys.diff('p1', 'synthetic-1'), { ...read, revision: 5 });
  });
  act(() => jest.advanceTimersByTime(5_000));
  expect(decided).toEqual([{ expectedRevision: 4 }]);
});

test('a change swiped before its diff was read names no revision: the server decides', () => {
  jest.useFakeTimers();
  const decided: unknown[] = [];
  const host = mount([change], (_item, _verdict, _feedback, reviewed) => decided.push(reviewed));
  act(() => button(host, 'Merge')!.click());
  act(() => jest.advanceTimersByTime(6_000));
  expect(decided).toEqual([{ expectedRevision: undefined }]);
});

test('a change that made a document shows the document; a drag and a click still belong to the card', async () => {
  const client = pairedAt(1, 'notes/cup-sizes.md');
  // The file as the change proposes it: the card reads it there, not at the change's `held:person`.
  client.setQueryData(fileContentKeys.file('p1', FILES_REF, 'notes/cup-sizes.md'), { type: 'text', content: 'Proposed cups' });
  const host = mount([change], () => {}, { client, projectId: 'p1' });
  await act(async () => { await import('../../markdown/markdown-frontmatter'); });
  const output = host.querySelector('[data-output-hero="notes/cup-sizes.md"]');
  expect(output).not.toBeNull();
  expect(output!.textContent).toContain('Proposed cups');
  expect(output!.closest('[inert]')).not.toBeNull();
});

test('a code change shows no picture', () => {
  const host = mount([change], () => {}, { client: pairedAt(1), projectId: 'p1' });
  expect(host.querySelector('[data-output-hero]')).toBeNull();
});
