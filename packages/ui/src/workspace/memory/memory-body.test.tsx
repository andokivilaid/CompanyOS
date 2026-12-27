import type { ProjectMemoryPage } from '@kortix/sdk';
import { afterEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { Component, lazy, type ReactNode, Suspense } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const browser = new Window({ url: 'http://localhost' });
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Text', 'Document', 'MutationObserver', 'DOMParser', 'Range', 'getComputedStyle'] as const) {
  const value = key === 'window' ? browser : key === 'getComputedStyle' ? browser.getComputedStyle.bind(browser) : browser[key];
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { MemoryBody } = await import('./memory-body');

let root: Root | null = null;
afterEach(() => root?.unmount());

class Boundary extends Component<{ onError: (error: Error) => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError = () => ({ failed: true });
  componentDidCatch(error: Error) {
    this.props.onError(error);
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

const noop = () => {};
const page: ProjectMemoryPage = {
  page_id: 'page-1',
  layer_id: 'company',
  type: 'other',
  title: 'Plan',
  summary: '',
  excerpt: '',
  updated_at: '2026-01-01T00:00:00.000Z',
  updated_by: { kind: 'person', user_id: null, name: 'Demo Person', agent: null },
  path: '/Project/Memory/plan.md',
  body: 'Synthetic page body.',
  sources: [],
  related: [],
  version_no: 1,
  can_edit: true,
  can_delete: true,
};

// The memory page loads the body lazily. React holds back the commit that
// replaces a fallback shown moments ago, and Tiptap destroys an editor that is
// not mounted 1 ms after its render: the body's effects start on a dead editor.
test('a body that commits after its fallback shows the page, not the error page', async () => {
  const LazyBody = lazy(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    return { default: MemoryBody };
  });
  const errors: string[] = [];
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  root.render(
    <Boundary onError={(error) => errors.push(error.message)}>
      <QueryClientProvider client={new QueryClient()}>
        <Suspense fallback="loading">
          <LazyBody projectId="project-1" page={page} pages={[]} editing={false} onSelectPage={noop} onDone={noop} onReload={noop} />
        </Suspense>
      </QueryClientProvider>
    </Boundary>,
  );
  const settled = () => errors.length > 0 || host.querySelector('.ProseMirror')?.textContent === page.body;
  for (let waited = 0; !settled() && waited < 2_000; waited += 5) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(errors).toEqual([]);
  expect(host.querySelector('.ProseMirror')?.textContent).toBe('Synthetic page body.');
});

// The editor also reports an update when it turns read-only: that is no edit, or closing asks to discard a saved page.
test('opening the editor and leaving it holds no unsaved edit', async () => {
  const drafts: boolean[] = [];
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const draw = (editing: boolean) =>
    root!.render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryBody projectId="project-1" page={page} pages={[]} editing={editing} onSelectPage={noop} onDone={noop} onReload={noop} onDraftChange={(next) => drafts.push(next)} />
      </QueryClientProvider>,
    );
  for (const editing of [false, true, false]) {
    draw(editing);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(drafts.length).toBeGreaterThan(0);
  expect(drafts).not.toContain(true);
});
