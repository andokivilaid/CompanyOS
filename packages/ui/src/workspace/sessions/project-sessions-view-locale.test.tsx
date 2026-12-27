import { afterEach, expect, mock, test } from 'bun:test';
import type { ProjectSession } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import deMessages from '../../../../../apps/web/translations/de.json';

const win = new Window({ url: 'http://localhost/workspaces/p1/sessions' });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true });
Object.assign(globalThis, {
  window: win, document: win.document, navigator: win.navigator,
  Event: win.Event, CustomEvent: win.CustomEvent,
  getComputedStyle: win.getComputedStyle.bind(win),
  MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
});

// Local noon: the calendar day and the clock read the same in every time zone.
const CREATED = new Date(2026, 0, 2, 12, 0).toISOString();
const ACTIVE = new Date(Date.now() - 5 * 60_000).toISOString();
const SESSION: ProjectSession = {
  session_id: 's1', project_id: 'p1', account_id: 'a1', branch_name: 's1', base_ref: 'dev',
  sandbox_provider: null, sandbox_id: null, sandbox_url: null, name: 'Report', custom_name: null,
  agent_name: null, status: 'stopped', error: null, metadata: {}, runtime_sessions: [],
  created_at: CREATED, updated_at: ACTIVE,
};

const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useFeatureFlag: () => ({ enabled: false, isLoading: false }),
  useProjectSessions: () => ({
    sessions: [SESSION], data: { pages: [{ items: [SESSION], next_cursor: null }] },
    isError: false, error: null, hasNextPage: false, isPlaceholderData: false, isScanning: false,
  }),
}));
mock.module('../../internal/hooks/use-review-session-summary', () => ({
  useSessionNeedsYouCounts: () => ({}),
}));
const { MotionGlobalConfig } = await import('motion/react');
MotionGlobalConfig.skipAnimations = true;
const { IntlTestProvider } = await import('../../test-utils/intl');
const { SidebarProvider } = await import('../../primitives/sidebar');
const { TooltipProvider } = await import('../../primitives/tooltip');
const { ProjectSessionsView } = await import('./project-sessions-view');

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
});

/** The page with its one session's detail open: the row's `<time>` and every detail value. */
async function renderPage(locale: 'en' | 'de') {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  await act(async () => root?.render(
    <QueryClientProvider client={client}>
      <IntlTestProvider locale={locale} messages={locale === 'de' ? deMessages : undefined}>
        <TooltipProvider><SidebarProvider><ProjectSessionsView projectId="p1" /></SidebarProvider></TooltipProvider>
      </IntlTestProvider>
    </QueryClientProvider>,
  ));
  await act(async () => host.querySelector<HTMLElement>('[role="row"] [aria-expanded]')?.click());
  return {
    time: host.querySelector('time'),
    details: [...host.querySelectorAll('dd')].map((node) => node.textContent?.replace(/\u202f/g, ' ')),
  };
}

test('German: the row age, its exact time and the detail date', async () => {
  const { time, details } = await renderPage('de');
  expect(time?.textContent).toBe('5 Min.');
  expect(time?.getAttribute('title')).toMatch(/^Letzte Aktivität: \d\d\.\d\d\.\d{4}, \d\d:\d\d$/);
  expect(details).toContain('02.01.2026, 12:00');
});

test('English is unchanged', async () => {
  const { time, details } = await renderPage('en');
  expect(time?.textContent).toBe('5m');
  expect(details).toContain('Jan 2, 2026, 12:00 PM');
});
