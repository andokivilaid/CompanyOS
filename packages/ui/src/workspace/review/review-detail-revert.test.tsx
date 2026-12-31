/**
 * Config Volume P1.8: a change request link (`/workspaces/<id>/change-requests/<cr>`)
 * opens the Review Center's detail pane. The pane reads the request itself, so
 * it says "Merged automatically", "Reverted" with the revert commit, "Checking",
 * and a held request's reason; and it offers Revert on a merged, not reverted
 * request to a viewer who may merge (the Ship it gate, `reviewVerdictAllowed`).
 *
 * Runs the real pane against `happy-dom` with the bundled English catalog;
 * the data hooks are stubs.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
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

let record: Record<string, unknown> = {};
const revertCalls: string[] = [];
const idleMutation = { mutate() {}, isPending: false, error: null, variables: undefined };
const changeRequests = await import('../../files/project/hooks/use-change-requests');
mock.module('../../files/project/hooks/use-change-requests', () => ({
  ...changeRequests,
  useChangeRequest: () => ({
    data: {
      change_request: {
        cr_id: 'cr-1',
        number: 7,
        title: 'Tidy the footer',
        description: '',
        base_ref: 'main',
        head_ref: 'session/footer',
        created_at: '2026-12-04T08:00:00.000Z',
        ...record,
      },
    },
  }),
  useChangeRequestDiff: () => ({ data: { files: [], patch: '', files_changed: 0, additions: 0, deletions: 0 }, isLoading: false }),
  useChangeRequestMergePreview: () => ({ data: undefined, isLoading: false }),
  useRevertChangeRequest: () => ({
    ...idleMutation,
    mutate(crId: string) {
      revertCalls.push(crId);
    },
  }),
}));

const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { ProjectFilesProvider } = await import('../../files/project/context');
const { MOCK_ITEMS } = await import('./mock-data');
const { ReviewDetail } = await import('./review-detail');
type ReviewItem = (typeof MOCK_ITEMS)[number];

const base = MOCK_ITEMS.find((item) => item.id === 'rv-change-1') as Extract<ReviewItem, { kind: 'change' }>;
const item = (status: ReviewItem['status']) =>
  ({ ...base, id: 'cr:cr-1', status, detail: { ...base.detail, crId: 'cr-1', number: 7 } }) as ReviewItem;

const MERGED_AUTO = { status: 'merged', merge_mode: 'auto' };
const REVERTED = {
  ...MERGED_AUTO,
  revert: { commit_sha: '9f8e7d6c5b4a3210', reverted_by: 'u-1', reverted_at: '2026-12-04T09:00:00.000Z' },
};

let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(next: Record<string, unknown>, status: ReviewItem['status'], mayMerge: boolean) {
  record = next;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      <QueryClientProvider client={new QueryClient()}>
        <ProjectFilesProvider value={{ projectId: 'p1', ref: '', defaultBranch: 'main' }}>
            <ReviewDetail
              item={item(status)}
              actions={{
                resolve() {},
                decideAction() {},
                connected: true,
                allows: (_item, verdict) => verdict === 'approve' && mayMerge,
              }}
              onBack={() => {}}
              onResolved={() => {}}
            />
        </ProjectFilesProvider>
      </QueryClientProvider>,
    );
  });
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  record = {};
  revertCalls.length = 0;
  document.body.innerHTML = '';
});

const text = () => host?.textContent ?? '';
const buttons = (scope: ParentNode) => [...scope.querySelectorAll('button')] as HTMLButtonElement[];
const labels = (scope: ParentNode) => buttons(scope).map((b) => b.textContent?.trim() ?? '');
const click = (scope: ParentNode, label: string) => {
  const button = buttons(scope).find((b) => b.textContent?.trim() === label);
  if (!button) throw new Error(`no "${label}" button: ${labels(scope).join(', ')}`);
  act(() => button.click());
};

describe('the Review Center detail pane', () => {
  test('a request whose merge still runs on the server says "Merging…" on a disabled button, and offers no second Merge', () => {
    mount({ status: 'open', merging: true }, 'needs_you', true);
    expect(labels(host!)).toContain('Merging…');
    expect(labels(host!)).not.toContain('Merge');
    expect(buttons(host!).find((b) => b.textContent?.trim() === 'Merging…')!.disabled).toBe(true);
  });

  test('once that merge ended without landing, Merge is back', () => {
    mount({ status: 'open' }, 'needs_you', true);
    expect(labels(host!)).toContain('Merge');
    expect(labels(host!)).not.toContain('Merging…');
  });

  test('a request auto-merge merged says "Merged automatically"', () => {
    mount(MERGED_AUTO, 'approved', false);
    expect(text()).toContain('Merged automatically');
  });

  test('a reverted request says "Reverted" and names the revert commit, with no Revert', () => {
    mount(REVERTED, 'approved', true);
    expect(text()).toContain('Reverted');
    expect(text()).toContain('9f8e7d6');
    expect(labels(document)).not.toContain('Revert');
  });

  test('a held request shows the reason; a checked one says "Checking"', () => {
    mount({ status: 'open', auto_merge: { status: 'held', code: 'CR_AUTOMERGE_NOT_PERMITTED', reason: 'Needs a person.', agent: 'kortix', head_commit_sha: null, checked_at: '2026-12-04T08:01:00.000Z' } }, 'needs_you', true);
    expect(text()).toContain('Waits for a person to review and merge it.');
    expect(text()).toContain('Needs a person.');
    act(() => root?.unmount());
    document.body.innerHTML = '';
    mount({ status: 'open', auto_merge: { status: 'checking', code: null, reason: null, agent: 'kortix', head_commit_sha: null, checked_at: '2026-12-04T08:01:00.000Z' } }, 'needs_you', true);
    expect(text()).toContain('Checking');
  });

  test('a viewer who may not merge gets no Revert', () => {
    mount(MERGED_AUTO, 'approved', false);
    expect(labels(document)).not.toContain('Revert');
  });

  test('a viewer who may merge reverts after confirming', () => {
    mount(MERGED_AUTO, 'approved', true);
    click(document, 'Revert');
    expect(revertCalls).toEqual([]);
    const confirm = document.querySelector('[role="alertdialog"]')!;
    expect(confirm.textContent).toContain('Revert change request #7?');
    click(confirm, 'Revert');
    expect(revertCalls).toEqual(['cr-1']);
  });
});
