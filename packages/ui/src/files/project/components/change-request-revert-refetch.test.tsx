/**
 * Config Volume P1.8: a refused revert keeps its message on screen.
 *
 * A 409 makes the revert hook read the request again. When another person
 * reverted it first, that read returns the request reverted, so Revert is no
 * longer allowed and its trigger goes. The open confirm dialog, with the
 * server's message, stays until the person closes it.
 *
 * Real: the change request dialog, the Review detail pane, `useChangeRequest`,
 * `useRevertChangeRequest` and the SDK. Stubs: the HTTP fetch, the diff and
 * merge preview reads, and the permission probe (a manager).
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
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

const { configureKortix, PROJECT_ACTIONS } = await import('@kortix/sdk');
type ChangeRequest = import('@kortix/sdk').ChangeRequest;

const merged = {
  cr_id: 'cr-1',
  number: 7,
  title: 'Tidy the footer',
  description: '',
  status: 'merged',
  merge_mode: 'auto',
  base_ref: 'main',
  head_ref: 'session/footer',
  created_at: '2026-12-04T08:00:00.000Z',
  merged_at: '2026-12-04T08:05:00.000Z',
  closed_at: null,
} as unknown as ChangeRequest;
const reverted = {
  ...merged,
  revert: { commit_sha: '9f8e7d6c5b4a3210', reverted_by: 'u-2', reverted_at: '2026-12-04T09:00:00.000Z' },
} as ChangeRequest;
const REFUSAL = 'Change request #7 is already reverted by commit 9f8e7d6c5b4a. Nothing was reverted.';

/** What `GET …/change-requests/cr-1` answers now: another person reverts it once our POST is refused. */
let current: ChangeRequest = merged;
const calls: string[] = [];
configureKortix({
  backendUrl: 'http://api.example.test/v1',
  getToken: async () => 'synthetic',
  fetch: async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    calls.push(`${method} ${url.pathname}`);
    if (method === 'POST' && url.pathname.endsWith('/revert')) {
      current = reverted;
      return Response.json({ error: REFUSAL, code: 'CR_ALREADY_REVERTED' }, { status: 409 });
    }
    if (url.pathname.endsWith('/change-requests/cr-1')) return Response.json({ change_request: current });
    return Response.json({});
  },
});
afterAll(() => configureKortix({ backendUrl: '', getToken: async () => null }));

const changeRequests = await import('../hooks/use-change-requests');
mock.module('../hooks/use-change-requests', () => ({
  ...changeRequests,
  useChangeRequestDiff: () => ({ data: { files: [], patch: '', files_changed: 0, additions: 0, deletions: 0 }, isLoading: false }),
  useChangeRequestMergePreview: () => ({ data: undefined, isLoading: false }),
}));
mock.module('../hooks/use-change-request-recovery', () => ({
  useChangeRequestRecovery: () => ({ startRecovery() {}, startingCrId: null }),
}));
mock.module('../../../internal/lib/manifest-health', () => ({ useProjectManifestHealth: () => undefined }));
const projectCan = await import('../../../internal/lib/use-project-can');
const MANAGER = [PROJECT_ACTIONS.PROJECT_WRITE, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE, PROJECT_ACTIONS.PROJECT_REVIEW_ACT];
mock.module('../../../internal/lib/use-project-can', () => ({
  ...projectCan,
  useProjectCans: (_projectId: string, actions: readonly string[]) =>
    Object.fromEntries(actions.map((action) => [action, { allowed: (MANAGER as readonly string[]).includes(action) }])),
}));

const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { ProjectFilesProvider } = await import('../context');
const { ChangeRequestDetailDialog } = await import('./change-request-detail-dialog');
const { ReviewDetail } = await import('../../../workspace/review/review-detail');
const { MOCK_ITEMS } = await import('../../../workspace/review/mock-data');
type ReviewItem = (typeof MOCK_ITEMS)[number];

const base = MOCK_ITEMS.find((item) => item.id === 'rv-change-1') as Extract<ReviewItem, { kind: 'change' }>;
const item = { ...base, id: 'cr:cr-1', status: 'approved', detail: { ...base.detail, crId: 'cr-1', number: 7 } } as ReviewItem;

let root: Root | null = null;
let host: HTMLElement | null = null;
let client: InstanceType<typeof QueryClient>;

beforeEach(() => {
  current = merged;
  calls.length = 0;
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  client?.clear();
  document.body.innerHTML = '';
});

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });

async function mount(view: React.ReactNode) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      <QueryClientProvider client={client}>
        <ProjectFilesProvider value={{ projectId: 'p1', ref: '', defaultBranch: 'main' }}>{view}</ProjectFilesProvider>
      </QueryClientProvider>,
    );
  });
  await settle();
}

const buttons = (scope: ParentNode) => [...scope.querySelectorAll('button')] as HTMLButtonElement[];
const click = (scope: ParentNode | null, label: string) => {
  const button = scope ? buttons(scope).find((b) => b.textContent?.trim() === label) : undefined;
  if (!button) throw new Error(`no "${label}" button: ${scope ? buttons(scope).map((b) => b.textContent?.trim()).join(', ') : 'no scope'}`);
  act(() => button.click());
};
const alertDialog = () => document.querySelector('[role="alertdialog"]');

/**
 * The request reads reverted now, so the dialog's Revert sends nothing: a
 * second click would only get the same 409.
 */
function expectConfirmDisabled() {
  const confirm = buttons(alertDialog()!).find((b) => b.textContent?.trim() === 'Revert');
  expect(confirm?.disabled).toBe(true);
  act(() => confirm?.click());
  expect(calls.filter((c) => c.startsWith('POST ')).length).toBe(1);
}

/** Settle until `ready` holds, at most about 1 s: on a loaded runner a read answers after more than one settle. */
async function until(ready: () => boolean) {
  for (let i = 0; i < 100 && !ready(); i++) await settle();
}

/** Revert, confirm, the 409, the read that comes back reverted. */
async function revertRefusedThenRead() {
  await until(() => buttons(document.body).some((b) => b.textContent?.trim() === 'Revert'));
  click(document.body, 'Revert');
  click(alertDialog(), 'Revert');
  await until(() => document.body.textContent?.includes('Reverted in commit') === true);
  // The read after the refusal ran and saw the request reverted.
  expect(calls.filter((c) => c === 'GET /v1/workspaces/p1/change-requests/cr-1').length).toBeGreaterThanOrEqual(2);
  expect(calls).toContain('POST /v1/workspaces/p1/change-requests/cr-1/revert');
}

describe('a refused revert keeps its message after the request reads reverted', () => {
  test('the change request dialog', async () => {
    await mount(<ChangeRequestDetailDialog crId="cr-1" onClose={() => {}} />);
    await revertRefusedThenRead();
    // The dialog now reads the request as reverted: no Revert trigger.
    expect(document.body.textContent).toContain('Reverted in commit 9f8e7d6.');
    // The confirm dialog and the server's message stay.
    expect(alertDialog()?.textContent ?? '(no confirm dialog on screen)').toContain(REFUSAL);
    expectConfirmDisabled();
  });

  test('the Review detail pane', async () => {
    await mount(
      <ReviewDetail
        item={item}
        actions={{ resolve() {}, decideAction() {}, connected: true, allows: (_item, verdict) => verdict === 'approve' }}
        onBack={() => {}}
        onResolved={() => {}}
      />,
    );
    await revertRefusedThenRead();
    expect(document.body.textContent).toContain('Reverted in commit 9f8e7d6.');
    expect(alertDialog()?.textContent ?? '(no confirm dialog on screen)').toContain(REFUSAL);
    expectConfirmDisabled();
  });
});
