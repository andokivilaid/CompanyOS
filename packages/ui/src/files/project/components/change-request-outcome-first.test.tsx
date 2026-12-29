/**
 * Review outcomes (flag `review_outcome`) in the change request dialog that
 * opens over a page: on, a change with a video leads with its player and folds
 * its files; off, and for a change that is only code, the file list is open.
 *
 * Real: the dialog, `ChangeOutcome`, the flag read and the SDK. Stubs: the HTTP
 * fetch, the diff and merge preview reads, and the permission probe.
 */
import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const win = new Window({ width: 1440, height: 900 });
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
globals.location = win.location;
globals.history = win.history;
globals.localStorage = win.localStorage;
globals.customElements = win.customElements;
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
const { qk } = await import('@kortix/sdk/react');

const cr = {
  cr_id: 'cr-1',
  number: 1,
  title: 'Add pixel dog animation',
  description: 'Adds the 15 s animation.',
  status: 'open',
  merge_mode: 'auto',
  base_ref: 'main',
  head_ref: 'pixel-dog',
  created_at: '2026-12-28T08:00:00.000Z',
};
configureKortix({
  backendUrl: 'http://api.example.test/v1',
  getToken: async () => 'synthetic',
  fetch: async (input) => {
    const { pathname } = new URL(String(input instanceof Request ? input.url : input));
    return Response.json(pathname.endsWith('/change-requests/cr-1') ? { change_request: cr } : {});
  },
});
afterAll(() => configureKortix({ backendUrl: '', getToken: async () => null }));

let paths: string[] = [];
const changeRequests = await import('../hooks/use-change-requests');
mock.module('../hooks/use-change-requests', () => ({
  ...changeRequests,
  useChangeRequestDiff: () => ({
    data: {
      head_ref: 'pixel-dog',
      head_sha: 'abc123',
      patch: '',
      files: paths.map((path) => ({ path, status: 'added', additions: 1, deletions: 0 })),
    },
    isLoading: false,
  }),
  useChangeRequestMergePreview: () => ({ data: undefined, isLoading: false }),
}));
mock.module('../hooks/use-change-request-recovery', () => ({
  useChangeRequestRecovery: () => ({ startRecovery() {}, startingCrId: null }),
}));
mock.module('../../../internal/lib/manifest-health', () => ({ useProjectManifestHealth: () => undefined }));
const projectCan = await import('../../../internal/lib/use-project-can');
mock.module('../../../internal/lib/use-project-can', () => ({ ...projectCan, useProjectCans: () => ({}) }));

const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { ProjectFilesProvider } = await import('../context');
const { ChangeRequestDetailDialog } = await import('./change-request-detail-dialog');

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

async function open(flag: boolean, files: string[]) {
  paths = files;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(qk.project.summary('p1'), { project_id: 'p1', experimental: { review_outcome: flag } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <QueryClientProvider client={client}>
        <ProjectFilesProvider value={{ projectId: 'p1', ref: '', defaultBranch: 'main' }}>
          <ChangeRequestDetailDialog crId="cr-1" onClose={() => undefined} />
        </ProjectFilesProvider>
      </QueryClientProvider>,
    ),
  );
  for (let i = 0; i < 100 && !document.body.textContent?.includes('Adds the 15 s animation.'); i++) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
  return {
    player: document.querySelector('[data-output-player]')?.getAttribute('data-output-player') ?? null,
    details: document.querySelector('[data-testid="change-details"]') as HTMLButtonElement | null,
    filesShown: () => document.body.textContent!.includes('Expand all') || document.body.textContent!.includes('Collapse all'),
  };
}

const ANIMATION = ['ref/provenance.md', 'src/index.html', 'src/scene.js', 'src/data.js', 'out/dog.mp4'];

test('flag on: the video leads and the files wait behind Details', async () => {
  const dialog = await open(true, ANIMATION);
  expect(dialog.player).toBe('out/dog.mp4');
  expect(dialog.filesShown()).toBe(false);
  await act(async () => dialog.details!.click());
  expect(dialog.filesShown()).toBe(true);
});

test('flag on: a change that is only code, or code with a README, keeps its open file list', async () => {
  const dialog = await open(true, ['README.md', 'src/totals.ts']);
  expect(dialog.player).toBeNull();
  expect(dialog.details).toBeNull();
  expect(dialog.filesShown()).toBe(true);
});

test('flag off: the message and the open file list, as before', async () => {
  const dialog = await open(false, ANIMATION);
  expect(dialog.player).toBeNull();
  expect(dialog.details).toBeNull();
  expect(dialog.filesShown()).toBe(true);
});
