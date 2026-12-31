/**
 * Drive-style Access Plan A6.9: an accept the API refuses because the
 * suggestion is not the one the person reviewed (409 `suggestion_changed`,
 * 400 `expected_revision_required`) merged nothing. The dialog stays open and
 * says so in one sentence above the diff, which the merge hook reads again;
 * no toast repeats the server's text. Any other refusal is a toast in plain
 * words, mapped from its status and code (`merge-failure.ts`).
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

const SENTENCE = 'This suggestion changed: review it again before you accept it.';
const PERSON = '33333333-2222-4333-8444-555555555555';

/** The refusal the next Merge answers, and the merge state the dialog reads. */
let refusal: Error & { status?: number; code?: string } = new Error('unset');
let mergeState: { error: unknown; variables: string | undefined; submittedAt?: number } = { error: null, variables: undefined };
/** The merge preview the dialog reads, and when it was read. */
const READY = { data: { is_up_to_date: false, can_merge: true, conflicts: [] as string[] }, dataUpdatedAt: 0 };
let preview = READY;
const toasts: string[] = [];
/** The server still runs a merge of the request. */
let merging = false;

const changeRequests = await import('@kortix/ui/files/project/hooks/use-change-requests');
mock.module('@kortix/ui/files/project/hooks/use-change-requests', () => ({
  ...changeRequests,
  useChangeRequest: () => ({
    data: {
      change_request: {
        cr_id: 'cr-1',
        number: 7,
        title: 'Synthetic suggestion',
        description: '',
        status: 'open',
        base_ref: 'main',
        head_ref: 'held:person',
        origin_session_id: null,
        created_by: PERSON,
        metadata: {},
        created_at: '2026-12-12T08:00:00.000Z',
        closed_at: null,
        merged_at: null,
        ...(merging ? { merging } : {}),
      },
    },
  }),
  useChangeRequestDiff: () => ({ data: { files: [], patch: '' }, isLoading: false }),
  useChangeRequestMergePreview: () => preview,
  useMergeChangeRequest: () => ({
    isPending: false,
    ...mergeState,
    mutate: (crId: string, options?: { onError?: (error: Error) => void }) => {
      mergeState = { error: refusal, variables: crId, submittedAt: 1_000 };
      options?.onError?.(refusal);
    },
  }),
  useCloseChangeRequest: () => ({ mutate() {}, isPending: false }),
  useReopenChangeRequest: () => ({ mutate() {}, isPending: false }),
}));
const toast = await import('@kortix/ui/toast');
mock.module('@kortix/ui/toast', () => ({
  ...toast,
  errorToast: (message: string) => {
    toasts.push(message);
  },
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
    Object.fromEntries(actions.map((action) => [action, { allowed: true }])),
}));

const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { NextIntlClientProvider } = await import('@/i18n/use-translations');
const { ApiError } = await import('@kortix/sdk');
const messages = (await import('../../../../translations/en.json')).default;
const { ProjectFilesProvider } = await import('@kortix/ui/files/project/context');
const { ChangeRequestDetailDialog } = await import('@kortix/ui/files/project/components/change-request-detail-dialog');

let root: Root | null = null;
let host: HTMLElement | null = null;
const client = new QueryClient();

function render() {
  act(() => {
    root!.render(
      <QueryClientProvider client={client}>
        <NextIntlClientProvider locale="en" messages={messages} onError={() => {}}>
          <ProjectFilesProvider value={{ projectId: 'p1', ref: '', defaultBranch: 'main' }}>
            <ChangeRequestDetailDialog crId="cr-1" onClose={() => {}} />
          </ProjectFilesProvider>
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
  });
}

function mount() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  render();
}

/** Clicks Merge (the accept), then renders again: the stub's merge state now holds the refusal. */
function apply() {
  const button = [...document.querySelectorAll('[role="dialog"] button')].find(
    (b) => b.textContent?.trim() === 'Merge',
  ) as HTMLButtonElement | undefined;
  if (!button) throw new Error('no Merge button');
  act(() => button.click());
  render();
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  mergeState = { error: null, variables: undefined };
  merging = false;
  preview = READY;
  toasts.length = 0;
  document.body.innerHTML = '';
});

const dialogText = () => document.querySelector('[role="dialog"]')?.textContent ?? '';

describe('a merge the server still runs', () => {
  test('the dialog says "Merging…" on a disabled button, and offers no Dismiss meanwhile', () => {
    merging = true;
    mount();
    const buttons = [...document.querySelectorAll('[role="dialog"] button')] as HTMLButtonElement[];
    const named = (label: string) => buttons.find((b) => b.textContent?.trim() === label);
    expect(named('Merging…')?.disabled).toBe(true);
    expect(named('Merge')).toBeUndefined();
    expect(named('Dismiss')?.disabled).toBe(true);
  });
});

describe('an accept the API refuses', () => {
  for (const [status, code] of [
    [409, 'suggestion_changed'],
    [400, 'expected_revision_required'],
  ] as const) {
    test(`${status} ${code}: one sentence in the dialog, no toast`, () => {
      refusal = new ApiError(`Change request #7 changed since revision 2: it is at revision 3. Nothing was merged.`, {
        status,
        code,
        details: { revision: 3 },
      });
      mount();
      expect(dialogText()).not.toContain(SENTENCE);
      apply();
      expect(dialogText()).toContain(SENTENCE);
      expect(toasts).toEqual([]);
    });
  }

  test('any other refusal is a toast in plain words, and no stale sentence', () => {
    refusal = new ApiError('Accepting this suggestion needs write on /Config/agents/scout.yaml; the merging person has read there.', {
      status: 403,
      code: 'config_level_insufficient',
    });
    mount();
    apply();
    expect(dialogText()).not.toContain(SENTENCE);
    // A 403 with no mapped code reads as the merge refusal, not the server text.
    expect(toasts).toEqual(['You do not have permission to merge here.']);
  });

  test('a conflict blocks the merge until a newer read says it is resolved', () => {
    refusal = new ApiError('conflict', { status: 409, code: 'MERGE_CONFLICT', details: { conflicts: ['skills/notes/SKILL.md'] } });
    Object.assign(refusal, { data: { conflicts: ['skills/notes/SKILL.md'] } });
    const mergeButton = () => [...document.querySelectorAll('[role="dialog"] button')].some((b) => b.textContent?.trim() === 'Merge');
    mount();
    apply();
    expect(dialogText()).toContain('skills/notes/SKILL.md');
    expect(mergeButton()).toBe(false);
    // The agent resolved it: the preview read after the refusal merges.
    preview = { ...READY, dataUpdatedAt: 2_000 };
    render();
    expect(dialogText()).not.toContain('skills/notes/SKILL.md');
    expect(mergeButton()).toBe(true);
  });
});
