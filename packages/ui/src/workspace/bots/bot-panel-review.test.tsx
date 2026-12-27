import type { Bot } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';

import { IntlTestProvider } from '../../test-utils/intl';
import { TestUiHost } from '../../test-utils/ui-host';

const at = '2026-12-01T00:00:00.000Z';
const review = (id: string, kind: string, status: string, title: string, over = {}) => ({ review_item_id: id, kind, status, title, risk: 'low', detail: {}, metadata: {}, created_at: at, updated_at: at, ...over });
const ITEMS = [
  review('cr:1', 'change', 'approved', 'Add the orders page', { detail: { number: 7 } }),
  review('u1', 'output', 'needs_you', 'Launch picture', { origin_session_title: 'Launch' }),
  review('call:9', 'approval', 'waiting', 'Send the mail'),
];
const need = (id: string, kind: string, title: string, href: string, over = {}) => ({ id, kind, title, href, detail: null, agent_name: 'ledger', bot_id: 'ledger', session_id: 's1', created_at: at, resolved_at: null, ...over });
const FEED = { items: [need('review:u1', 'review', 'Launch picture', '/review?id=u1', { review_kind: 'output' }), need('ask:question:1', 'question', 'Which colour?', '/sessions/s1')], total: 2, resolved_today: [], by_bot: {} };
const sdk = await import('@kortix/sdk');
const queries: unknown[] = [];
mock.module('@kortix/sdk', () => ({ ...sdk, listReviewItems: async (_project: string, query: unknown) => (queries.push(query), { review_items: ITEMS, next_cursor: null }) }));
const react = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({ ...react, useNeedsYou: () => ({ data: FEED, isPending: false, isError: false, refetch: async () => {} }) }));
let canRead = true;
let canAct = true;
const projectCan = await import('../../internal/lib/use-project-can');
mock.module('../../internal/lib/use-project-can', () => ({ ...projectCan, useProjectCan: (_project: string, action: string) => ({ allowed: action === 'project.review.act' ? canAct : canRead, reason: null, isLoading: false, isError: false }) }));
mock.module('./bot-ask-over-page', () => ({ AskOverPage: ({ ask }: { ask: { title: string } | null }) => (ask ? <div role="dialog">{ask.title}</div> : null) }));

const page = new Window({ url: 'https://app.example.test' });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, window: page });
for (const key of ['document', 'navigator', 'localStorage', 'Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLIFrameElement', 'SVGElement', 'ShadowRoot', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'])
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: (page as unknown as Record<string, unknown>)[key] });

const { BotPanelReview } = await import('./bot-panel-review');
const { AgentPanelProvider } = await import('./agent-panel-context');
const { TooltipProvider } = await import('../../primitives/tooltip');
const { createRoot } = await import('react-dom/client');

async function mountPanel() {
  const host = page.document.createElement('div');
  page.document.body.append(host);
  const root = createRoot(host as unknown as Element);
  const panel = { projectId: 'project-1', bot: { bot_id: 'ledger', name: 'Ledger' } as Bot, agentName: 'ledger', folder: false, sessions: [], open: () => {}, pins: {} as never };
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  await act(async () =>
    root.render(
      <IntlTestProvider>
        <TestUiHost params={{ id: 'project-1' }} pathname="/workspaces/project-1/agent/ledger">
          <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <TooltipProvider>
              <AgentPanelProvider value={panel}>
                <BotPanelReview />
              </AgentPanelProvider>
            </TooltipProvider>
          </QueryClientProvider>
        </TestUiHost>
      </IntlTestProvider>,
    ),
  );
  await settle();
  return { host, root };
}

test('what waits on the person is on top, whatever its kind, and a row opens on the page', async () => {
  const { host, root } = await mountPanel();
  expect(queries).toEqual([{ limit: 200, agent: 'ledger' }]);
  expect([...host.querySelectorAll('[role=heading]')].map((node) => node.textContent!)).toEqual(['Needs you2', 'Waiting1', 'Done1']);
  const rows = [...host.querySelectorAll('li')];
  expect(rows).toHaveLength(4);
  expect(rows[0]!.textContent).toContain('Launch picture');
  expect(rows[0]!.textContent).toContain('Output');
  expect(rows[0]!.querySelector('a')!.getAttribute('href')).toContain('/review?id=u1');
  expect(rows[3]!.textContent).toContain('#7');
  expect(rows[3]!.querySelector('.sr-only')!.textContent).toBe('Merged');
  const question = rows.find((row) => row.textContent!.includes('Which colour?'))!;
  await act(async () => question.querySelector('a')!.click());
  expect(host.querySelector('[role="dialog"]')!.textContent).toBe('Which colour?');
  await act(async () => root.unmount());
});

test('a person who may read reviews but not decide them sees an open one under Waiting', async () => {
  canAct = false;
  ITEMS.push(review('u2', 'output', 'needs_you', 'Price list'));
  const { host, root } = await mountPanel();
  expect([...host.querySelectorAll('[role=heading]')].map((node) => node.textContent!)).toEqual(['Needs you2', 'Waiting2', 'Done1']);
  await act(async () => root.unmount());
  canAct = true;
  ITEMS.pop();
});

test('without review access the list is not read, and what waits on the person still shows', async () => {
  canRead = false;
  queries.length = 0;
  const { host, root } = await mountPanel();
  expect(queries).toEqual([]);
  expect([...host.querySelectorAll('[role=heading]')].map((node) => node.textContent!)).toEqual(['Needs you2']);
  await act(async () => root.unmount());
});
