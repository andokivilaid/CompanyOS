import { afterEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import type { ReactNode } from 'react';

/**
 * Opening Preview from a cold session: the real workspace and panel provider,
 * with the two downloaded chunks (detail shell and Preview) held by the test.
 */
const page = new Window({ url: 'http://localhost/', width: 1440, height: 900 });
const g = globalThis as Record<string, unknown>;
const w = page as unknown as Record<string, unknown>;
for (const key of Object.getOwnPropertyNames(page)) if (!(key in g)) g[key] = w[key];
for (const key of ['document', 'navigator', 'HTMLElement', 'Node', 'Element', 'Event', 'CustomEvent', 'MouseEvent', 'getComputedStyle', 'localStorage', 'sessionStorage']) g[key] = w[key];
g.window = page;
g.IS_REACT_ACT_ENVIRONMENT = true;

// The split needs a real browser layout; its size is not under test.
mock.module('../primitives/resizable', () => ({
  ResizablePanelGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ResizableHandle: () => null,
  ResizablePanel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const requested: string[] = [];
const shell = Promise.withResolvers<void>();
const preview = Promise.withResolvers<void>();
mock.module('../session/panel/session-detail-panel', async () => {
  requested.push('shell');
  await shell.promise;
  const { useOptionalSessionPanel } = await import('../internal/stores/session-panel-context');
  return { SessionDetailPanel: () => useOptionalSessionPanel()?.detail?.body };
});
mock.module('../session/panel/easy/app-preview', async () => {
  requested.push('preview');
  await preview.promise;
  return { AppPreview: () => <p>Preview controls</p>, AppPreviewBooting: () => null };
});

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { UiProvider } = await import('../providers/ui-provider');
const { useKortixComputerStore } = await import('../internal/stores/kortix-computer-store');
const { SessionLayout } = await import('./session-workspace');

const host = document.body.appendChild(document.createElement('div'));
const root = createRoot(host);
afterEach(async () => {
  await act(async () => root.unmount());
});

test('Preview paints a closable loading state while its code downloads, and both chunks start on the click', async () => {
  const openPreview = () => act(async () => useKortixComputerStore.getState().requestQuickView('browser', 's1'));
  await act(async () => root.render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <UiProvider><SessionLayout sessionId="s1"><p>Chat</p></SessionLayout></UiProvider>
    </QueryClientProvider>,
  ));
  expect(requested).toEqual([]);

  await openPreview();
  expect(requested.toSorted()).toEqual(['preview', 'shell']);
  expect(host.querySelector('[role="status"]')?.textContent).toBe('Loading preview…');

  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Close"]')?.click());
  expect(useKortixComputerStore.getState().isSidePanelOpen).toBe(false);

  await openPreview();
  await act(async () => shell.resolve());
  expect(host.querySelector('[role="status"]')?.textContent).toBe('Loading preview…');

  await act(async () => preview.resolve());
  expect(host.textContent).toContain('Preview controls');
  expect(host.textContent).not.toContain('Loading preview…');
});
