/**
 * Config Volume P1.8: the change request dialog reads `merge_mode`,
 * `auto_merge` and `revert` from the SDK.
 *
 * - A request auto-merge merged says "Merged automatically".
 * - A reverted request says "Reverted" and names the revert commit.
 * - An open request auto-merge holds shows the hold's reason; one a run checks
 *   now says "Checking".
 * - A merged, not reverted request offers Revert to a viewer who may merge
 *   (project.write + project.gitops.merge, the Apply changes gate). Revert
 *   asks first, then calls the revert mutation; a 409 or 403 answer shows the
 *   server's message.
 *
 * Runs the real dialog against `happy-dom`; the data hooks are stubs.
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

type Record_ = Record<string, unknown>;
let request: Record_ = {};
let leaves: Record<string, { allowed: boolean }> = {};
const revertCalls: string[] = [];
type RevertOptions = { onSuccess?: (data: unknown) => void; onError?: (error: Error) => void };
/** What the next revert answers: nothing (pending), a success, or a refusal. */
let revertOutcome: ((options: RevertOptions) => void) | null = null;
/** The revert mutation runs (a request in flight). */
let revertPending = false;

const idleMutation = { mutate() {}, isPending: false, error: null, variables: undefined };
const changeRequests = await import('@kortix/ui/files/project/hooks/use-change-requests');
mock.module('@kortix/ui/files/project/hooks/use-change-requests', () => ({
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
        merged_at: null,
        closed_at: null,
        ...request,
      },
    },
  }),
  useChangeRequestDiff: () => ({ data: { files: [], patch: '' }, isLoading: false }),
  useChangeRequestMergePreview: () => ({ data: { is_up_to_date: false, can_merge: true, conflicts: [] } }),
  useMergeChangeRequest: () => idleMutation,
  useCloseChangeRequest: () => idleMutation,
  useReopenChangeRequest: () => idleMutation,
  useRevertChangeRequest: () => ({
    ...idleMutation,
    isPending: revertPending,
    mutate(crId: string, options: RevertOptions) {
      revertCalls.push(crId);
      revertOutcome?.(options);
    },
  }),
}));
mock.module('@kortix/ui/files/project/hooks/use-change-request-recovery', () => ({
  useChangeRequestRecovery: () => ({ startRecovery() {}, startingCrId: null }),
}));
mock.module('@kortix/ui/internal/lib/manifest-health', () => ({
  useProjectManifestHealth: () => undefined,
}));
const projectCan = await import('@kortix/ui/internal/lib/use-project-can');
mock.module('@kortix/ui/internal/lib/use-project-can', () => ({
  ...projectCan,
  useProjectCans: (_projectId: string, actions: readonly string[]) =>
    Object.fromEntries(actions.map((action) => [action, leaves[action] ?? { allowed: false }])),
}));

const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { NextIntlClientProvider } = await import('@/i18n/use-translations');
const { PROJECT_ACTIONS } = await import('@kortix/sdk');
const messages = (await import('../../../../translations/en.json')).default;
const { ProjectFilesProvider } = await import('@kortix/ui/files/project/context');
const { ChangeRequestDetailDialog } = await import('@kortix/ui/files/project/components/change-request-detail-dialog');

const { PROJECT_WRITE, PROJECT_GITOPS_PUSH, PROJECT_GITOPS_MERGE, PROJECT_REVIEW_ACT } = PROJECT_ACTIONS;
const grant = (...granted: string[]) => Object.fromEntries(granted.map((leaf) => [leaf, { allowed: true }]));
const READER = grant();
const REVIEWER = grant(PROJECT_WRITE, PROJECT_REVIEW_ACT);
const MANAGER = grant(PROJECT_WRITE, PROJECT_GITOPS_PUSH, PROJECT_GITOPS_MERGE, PROJECT_REVIEW_ACT);

const MERGED_AUTO = { status: 'merged', merge_mode: 'auto', merged_at: '2026-12-04T08:05:00.000Z' };
const REVERTED = {
  ...MERGED_AUTO,
  revert: { commit_sha: '9f8e7d6c5b4a3210', reverted_by: 'u-1', reverted_at: '2026-12-04T09:00:00.000Z' },
};
const autoMerge = (status: 'held' | 'checking', reason: string | null) => ({
  status,
  code: status === 'held' ? 'CR_AUTOMERGE_NOT_PERMITTED' : null,
  reason,
  agent: 'kortix',
  head_commit_sha: null,
  checked_at: '2026-12-04T08:01:00.000Z',
});

let root: Root | null = null;
let host: HTMLElement | null = null;

const queryClient = new QueryClient();
const tree = () => (
  <QueryClientProvider client={queryClient}>
    <NextIntlClientProvider locale="en" messages={messages} onError={() => {}}>
      <ProjectFilesProvider value={{ projectId: 'p1', ref: '', defaultBranch: 'main' }}>
        <ChangeRequestDetailDialog crId="cr-1" onClose={() => {}} />
      </ProjectFilesProvider>
    </NextIntlClientProvider>
  </QueryClientProvider>
);

function mount(next: Record<string, { allowed: boolean }>, cr: Record_) {
  leaves = next;
  request = cr;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(tree()));
}

/** Render again, as the mutation's state change does. */
const rerender = () => act(() => root!.render(tree()));

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  request = {};
  revertCalls.length = 0;
  revertOutcome = null;
  revertPending = false;
  document.body.innerHTML = '';
});

const dialogText = () => document.querySelector('[role="dialog"]')?.textContent ?? '';
const buttonsIn = (selector: string) =>
  [...document.querySelectorAll(`${selector} button`)] as HTMLButtonElement[];
const labels = (selector: string) => buttonsIn(selector).map((button) => button.textContent?.trim() ?? '');
const click = (selector: string, label: string) => {
  const button = buttonsIn(selector).find((b) => b.textContent?.trim() === label);
  if (!button) throw new Error(`no "${label}" button in ${selector}: ${labels(selector).join(', ')}`);
  act(() => button.click());
};

describe('labels', () => {
  test('a request auto-merge merged says "Merged automatically"', () => {
    mount(READER, MERGED_AUTO);
    expect(dialogText()).toContain('Merged automatically');
  });

  test('a reverted request says "Reverted" and names the revert commit', () => {
    mount(READER, REVERTED);
    expect(dialogText()).toContain('Reverted');
    expect(dialogText()).toContain('9f8e7d6');
    expect(dialogText()).not.toContain('Merged automatically');
  });

  test('an open request auto-merge holds shows the reason', () => {
    mount(READER, { status: 'open', auto_merge: autoMerge('held', 'The agent may not merge configuration changes.') });
    expect(dialogText()).toContain('Waits for a person to review and merge it.');
    expect(dialogText()).toContain('The agent may not merge configuration changes.');
  });

  test('an open request a run checks now says "Checking"', () => {
    mount(READER, { status: 'open', auto_merge: autoMerge('checking', null) });
    expect(dialogText()).toContain('Checking');
  });
});

describe('Revert', () => {
  test('a reader and a reviewer without the merge leaf get no Revert', () => {
    mount(READER, MERGED_AUTO);
    expect(labels('[role="dialog"]')).not.toContain('Revert');
    act(() => root?.unmount());
    document.body.innerHTML = '';
    mount(REVIEWER, MERGED_AUTO);
    expect(labels('[role="dialog"]')).not.toContain('Revert');
  });

  test('a viewer who may not revert gets no footer bar at all, not an empty one', () => {
    // The footer bar holds only Revert on a merged request.
    const footerBars = () =>
      [...document.querySelectorAll('[role="dialog"] div')].filter(
        (div) => div.classList.contains('border-t') && div.classList.contains('bg-sidebar/95'),
      );
    mount(READER, MERGED_AUTO);
    expect(footerBars()).toHaveLength(0);
    act(() => root?.unmount());
    document.body.innerHTML = '';
    mount(MANAGER, REVERTED);
    expect(footerBars()).toHaveLength(0);
    act(() => root?.unmount());
    document.body.innerHTML = '';
    // A manager on a merged request gets the bar, with Revert in it.
    mount(MANAGER, MERGED_AUTO);
    expect(footerBars()).toHaveLength(1);
    expect(footerBars()[0].textContent).toContain('Revert');
  });

  test('an already reverted request offers no Revert, even to a manager', () => {
    mount(MANAGER, REVERTED);
    expect(labels('[role="dialog"]')).not.toContain('Revert');
  });

  test('a manager reverts a merged request after confirming it', () => {
    mount(MANAGER, MERGED_AUTO);
    click('[role="dialog"]', 'Revert');
    // The first click only asks.
    expect(revertCalls).toEqual([]);
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('Revert change request #7?');
    click('[role="alertdialog"]', 'Revert');
    expect(revertCalls).toEqual(['cr-1']);
  });

  test('while a revert runs, neither Revert sends a second one', () => {
    // The request stays in flight: the mutation is pending until it answers.
    revertOutcome = () => {
      revertPending = true;
    };
    mount(MANAGER, MERGED_AUTO);
    click('[role="dialog"]', 'Revert');
    click('[role="alertdialog"]', 'Revert');
    rerender();
    const confirm = buttonsIn('[role="alertdialog"]').find((b) => /Revert/.test(b.textContent ?? ''));
    expect(confirm?.disabled).toBe(true);
    const opener = buttonsIn('[role="dialog"]:not([role="alertdialog"])').find((b) => b.textContent?.trim() === 'Revert');
    expect(opener?.disabled).toBe(true);
    act(() => confirm?.click());
    expect(revertCalls).toEqual(['cr-1']);
  });

  test('a 409 refusal shows the server message', () => {
    revertOutcome = ({ onError }) =>
      onError?.(Object.assign(new Error('Branch "main" no longer holds any change of change request #7. Nothing was reverted.'), { status: 409, code: 'CR_REVERT_EMPTY' }));
    mount(MANAGER, MERGED_AUTO);
    click('[role="dialog"]', 'Revert');
    click('[role="alertdialog"]', 'Revert');
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Branch "main" no longer holds any change of change request #7. Nothing was reverted.',
    );
  });

  test('a 403 refusal shows the server message', () => {
    revertOutcome = ({ onError }) =>
      onError?.(Object.assign(new Error('You need project.gitops.merge to do this.'), { status: 403 }));
    mount(MANAGER, MERGED_AUTO);
    click('[role="dialog"]', 'Revert');
    click('[role="alertdialog"]', 'Revert');
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('You need project.gitops.merge to do this.');
  });
});
