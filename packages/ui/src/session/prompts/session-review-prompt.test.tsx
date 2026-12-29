import type { ApiReviewItem, ReviewWorkAction } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';

import { IntlTestProvider } from '../../test-utils/intl';

const page = new Window({ url: 'https://app.example.test' });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, window: page });
for (const key of ['document', 'navigator', 'Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLIFrameElement', 'SVGElement', 'ShadowRoot', 'Event', 'MouseEvent', 'KeyboardEvent', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'])
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: (page as unknown as Record<string, unknown>)[key] });

const sdk = await import('@kortix/sdk');
const sent: ReviewWorkAction[] = [];
let online = false;
mock.module('@kortix/sdk', () => ({
  ...sdk,
  actReviewItem: async (_project: string, _id: string, action: ReviewWorkAction) => {
    sent.push(action);
    if (!online) throw new Error('offline');
    return { metadata: { work: { events: [{ id: '1', kind: action.verdict }] } } };
  },
}));
mock.module('../../workspace/review/work-thumb', () => ({ WorkThumb: () => <i data-thumb="" /> }));
mock.module('../../primitives/toast', () => ({ successToast: () => {}, errorToast: () => {}, infoToast: () => {}, undoToast: () => {} }));
mock.module('./session-change-request-prompt', () => ({ ChangeRequestAsk: ({ request }: { request: { title: string } }) => <p>{request.title}</p> }));

const { SessionReviewPrompt } = await import('./session-review-prompt');
const { createRoot } = await import('react-dom/client');

const output = (id: string, over: Partial<ApiReviewItem> = {}, files = ['launch.png']) => ({
  id,
  title: `Output ${id}`,
  item: {
    review_item_id: id, kind: 'output', status: 'needs_you', risk: 'low', title: `Output ${id}`, summary: 'Ready to look at.', detail: {},
    metadata: { work: { revision: 2, next: 'Publish it.', reviewer_id: 'user-1', can_act: true, events: [], files: files.map((path) => ({ path, ref: 'a'.repeat(40) })) } },
    ...over,
  } as unknown as ApiReviewItem,
});

test('outputs come before changes in one card; a failed answer keeps the note and its key', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  const show = (outputs: ReturnType<typeof output>[]) =>
    act(async () =>
      root.render(
        <IntlTestProvider>
          <QueryClientProvider client={client}>
            <SessionReviewPrompt projectId="p1" outputs={outputs} requests={[{ cr_id: 'cr-1', title: 'A change' }]} onOpenChange={() => {}} onHide={() => {}} />
          </QueryClientProvider>
        </IntlTestProvider>,
      ),
    );
  const button = (label: string) => [...host.querySelectorAll('button')].find((node) => node.textContent === label || node.getAttribute('aria-label') === label)!;
  const click = (label: string) => act(async () => {
      button(label).click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

  await show([output('one')]);
  expect(host.querySelectorAll('section')).toHaveLength(1);
  expect(host.textContent).toContain('1 of 2');
  expect(host.textContent).toContain('Approve this work?');
  expect(host.textContent).toContain('Ready to look at.');

  await click('Request changes');
  const note = host.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(page.HTMLTextAreaElement.prototype, 'value')!.set!.call(note, 'Use the new logo.');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('Request changes');
  expect(host.querySelector('[role=alert]')!.textContent).toBe('Couldn’t confirm your response. Try again.');
  expect(host.querySelector('textarea')!.value).toBe('Use the new logo.');
  online = true;
  await click('Request changes');
  expect(sent.map(({ verdict, feedback, revision }) => [verdict, feedback, revision])).toEqual([
    ['changes', 'Use the new logo.', 2],
    ['changes', 'Use the new logo.', 2],
  ]);
  expect(sent[1]!.key).toBe(sent[0]!.key);

  // Decided: the list drops it, and the change takes its place in the same card.
  await show([]);
  expect(host.querySelector('[data-cr-id]')!.getAttribute('data-cr-id')).toBe('cr-1');
  await act(async () => root.unmount());
});

test('several files or a high risk open first: no Approve on the card', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  for (const waiting of [output('many', {}, ['a.png', 'b.png']), output('risky', { risk: 'high' })]) {
    await act(async () =>
      root.render(
        <IntlTestProvider>
          <QueryClientProvider client={new QueryClient()}>
            <SessionReviewPrompt key={waiting.id} projectId="p1" outputs={[waiting]} requests={[]} onOpenChange={() => {}} onHide={() => {}} />
          </QueryClientProvider>
        </IntlTestProvider>,
      ),
    );
    const labels = [...host.querySelectorAll('button')].map((node) => node.textContent);
    expect(labels).toContain('Review');
    expect(labels).not.toContain('Approve');
  }
  await act(async () => root.unmount());
});
