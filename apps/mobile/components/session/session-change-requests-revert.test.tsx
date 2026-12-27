import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create } from 'react-test-renderer';
import type { ChangeRequest, ReviewItem } from '@kortix/sdk';

// Config Volume P1.8: a session's change request rows read the request itself
// (`merge_mode`, `auto_merge`, `revert`), and a merged, not reverted request
// offers Revert to a viewer who may merge. Revert asks first; a 409 or 403
// answer shows the server's message in the dialog.
// Real: the rows, the dialog, the labels. Stubs: primitives and the data hook.

const host = (name: string) => ({ children, ...props }: any) => React.createElement(name, props, children);
let rows: any[] = [];
const revertCalls: string[] = [];
type Options = { onSuccess?: () => void; onError?: (error: Error) => void };
let revertOutcome: ((options: Options) => void) | null = null;
const toasts: string[] = [];

mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('@/components/kortix/settings-list', () => ({
  SettingsGroup: host('Group'),
  SettingsRow: (props: any) => {
    rows.push(props);
    return React.createElement('Row', null, props.right);
  },
}));
mock.module('@/components/review/review-icons', () => ({ REVIEW_KIND_ICONS: { change: 'icon' } }));
mock.module('@/components/ui/icon', () => ({ Icon: host('Icon') }));
mock.module('@/components/ui/button', () => ({ Button: host('Button') }));
mock.module('@/components/ui/text', () => ({ Text: host('Text') }));
mock.module('@/lib/haptics', () => ({ haptics: { tap() {}, success() {}, warning() {} } }));
mock.module('@/lib/review/review-meta', () => ({ reviewItemTone: () => 'muted' }));
mock.module('@/lib/utils/theme', () => ({ THEME: { light: { mutedForeground: '#000' }, dark: { mutedForeground: '#fff' }, accent: { light: {}, dark: {} } } }));
mock.module('@/components/kortix/toast-provider', () => ({
  useToast: () => ({ success: (text: string) => toasts.push(text), error: (text: string) => toasts.push(text) }),
}));
// The Android dialog: iOS shows the native alert (pending-confirm-dialog.tsx).
mock.module('@/components/kortix/confirm-dialog', () => ({ usesNativeConfirm: () => false, showNativeConfirm() {} }));
mock.module('@/components/ui/alert-dialog', () => ({
  AlertDialog: ({ open, children }: any) => (open ? React.createElement('alert-dialog', null, children) : null),
  AlertDialogContent: host('alert-content'),
  AlertDialogHeader: host('alert-header'),
  AlertDialogTitle: host('alert-title'),
  AlertDialogDescription: host('alert-description'),
  AlertDialogFooter: host('alert-footer'),
  AlertDialogCancel: ({ children }: any) => React.createElement('alert-cancel', null, children),
}));
const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useCans: (_scope: unknown, actions: readonly string[]) =>
    Object.fromEntries(actions.map((action) => [action, { allowed: true }])),
}));
mock.module('@/lib/projects/hooks', () => ({
  useSessionChangeRequestRecords: () => ({ data: [], refetch() {} }),
  useRevertChangeRequest: () => ({
    isPending: false,
    mutate(crId: string, options: Options) {
      revertCalls.push(crId);
      revertOutcome?.(options);
    },
  }),
}));

let SessionChangeRequests: typeof import('./SessionChangeRequests').SessionChangeRequests;
let SessionChangeRequestsContext: typeof import('./session-change-requests-context').SessionChangeRequestsContext;
let RevertChangeRequestDialog: typeof import('./RevertChangeRequestDialog').RevertChangeRequestDialog;
let SessionChangeRequestsProvider: typeof import('./SessionChangeRequestsProvider').SessionChangeRequestsProvider;
beforeAll(async () => {
  ({ SessionChangeRequestsProvider } = await import('./SessionChangeRequestsProvider'));
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  ({ SessionChangeRequests } = await import('./SessionChangeRequests'));
  ({ SessionChangeRequestsContext } = await import('./session-change-requests-context'));
  ({ RevertChangeRequestDialog } = await import('./RevertChangeRequestDialog'));
});

const item = {
  id: 'cr:cr-1',
  kind: 'change',
  status: 'approved',
  title: 'Tidy the footer',
  createdAt: '2026-12-04T08:00:00.000Z',
  sessionId: 'ps-1',
  detail: { crId: 'cr-1', number: 7 },
} as unknown as Extract<ReviewItem, { kind: 'change' }>;
const merged = {
  cr_id: 'cr-1',
  number: 7,
  status: 'merged',
  merge_mode: 'auto',
  base_ref: 'main',
} as ChangeRequest;
const reverted = {
  ...merged,
  revert: { commit_sha: '9f8e7d6c5b4a3210', reverted_by: 'u-1', reverted_at: '2026-12-04T09:00:00.000Z' },
} as ChangeRequest;

let tree: any;
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  rows = [];
  revertCalls.length = 0;
  revertOutcome = null;
  toasts.length = 0;
});

function renderRows(record: ChangeRequest | undefined, canMerge: boolean, requested: ChangeRequest[] = []) {
  act(() => {
    tree = create(
      <SessionChangeRequestsContext.Provider
        value={{ recordOf: () => record, canMerge, requestRevert: (cr) => requested.push(cr) }}>
        <SessionChangeRequests items={[item]} onOpen={() => {}} />
      </SessionChangeRequestsContext.Provider>,
    );
  });
}
const revertButton = () =>
  tree.root.findAll((node: any) => node.type === 'Button' && node.props.accessibilityLabel === 'Revert change request #7');

describe('session change request rows', () => {
  test('a request auto-merge merged reads "Merged automatically"', () => {
    renderRows(merged, false);
    expect(rows[0].description).toBe('Change request #7 · Merged automatically');
  });

  test('a reverted request names the revert commit and offers no Revert, even to a manager', () => {
    renderRows(reverted, true);
    expect(rows[0].description).toBe('Change request #7 · Reverted in commit 9f8e7d6');
    expect(revertButton()).toHaveLength(0);
  });

  test('a reader gets no Revert', () => {
    renderRows(merged, false);
    expect(revertButton()).toHaveLength(0);
  });

  test('a viewer who may merge gets Revert, and a press asks for it', () => {
    const requested: ChangeRequest[] = [];
    renderRows(merged, true, requested);
    expect(revertButton()).toHaveLength(1);
    act(() => revertButton()[0].props.onPress());
    expect(requested.map((cr) => cr.cr_id)).toEqual(['cr-1']);
    // Asking is not reverting: the dialog sends it.
    expect(revertCalls).toEqual([]);
  });
});

describe('the revert dialog', () => {
  function renderDialog(onClose = () => {}) {
    act(() => {
      tree = create(<RevertChangeRequestDialog projectId="proj-1" cr={merged} onClose={onClose} />);
    });
  }
  const press = (label: string) => {
    const button = tree.root.findAll(
      (node: any) => node.type === 'Button' && node.findAll((n: any) => n.type === 'Text' && n.props.children === label).length > 0,
    )[0];
    if (!button) throw new Error(`no "${label}" button`);
    act(() => button.props.onPress());
  };
  const dialogText = () =>
    tree.root
      .findAll((node: any) => node.type === 'Text' || node.type === 'alert-description' || node.type === 'alert-title')
      .flatMap((node: any) => React.Children.toArray(node.props.children).filter((c) => typeof c === 'string'))
      .join(' ');

  test('Revert calls the revert for this request, then closes and says so', () => {
    let closed = 0;
    revertOutcome = ({ onSuccess }) => onSuccess?.();
    renderDialog(() => closed++);
    expect(dialogText()).toContain('Revert change request #7?');
    press('Revert');
    expect(revertCalls).toEqual(['cr-1']);
    expect(closed).toBe(1);
    expect(toasts).toEqual(['Change request #7 reverted']);
  });

  test('a 409 refusal stays open with the server message', () => {
    revertOutcome = ({ onError }) =>
      onError?.(Object.assign(new Error('Change request #7 is already reverted. Nothing was reverted.'), { status: 409 }));
    renderDialog();
    press('Revert');
    expect(dialogText()).toContain('Change request #7 is already reverted. Nothing was reverted.');
  });

  test('a 403 refusal stays open with the server message', () => {
    revertOutcome = ({ onError }) => onError?.(Object.assign(new Error('You need project.gitops.merge to do this.'), { status: 403 }));
    renderDialog();
    press('Revert');
    expect(dialogText()).toContain('You need project.gitops.merge to do this.');
  });
});

describe('the provider', () => {
  test('a second Revert while the first runs is ignored: the dialog keeps the first request', () => {
    let ctx: React.ContextType<typeof SessionChangeRequestsContext> = null as any;
    const Capture = () => {
      ctx = React.useContext(SessionChangeRequestsContext);
      return null;
    };
    // The first revert is still running: no outcome yet.
    act(() => {
      tree = create(
        <SessionChangeRequestsProvider projectId="proj-1" sessionId="ps-1" busy={false}>
          <Capture />
        </SessionChangeRequestsProvider>,
      );
    });
    const title = () =>
      tree.root.findAll((node: any) => node.type === 'alert-title').map((node: any) => node.props.children).join('');
    act(() => ctx!.requestRevert(merged));
    expect(title()).toBe('Revert change request #7?');

    const other = { ...merged, cr_id: 'cr-2', number: 8 } as ChangeRequest;
    act(() => ctx!.requestRevert(other));
    expect(title()).toBe('Revert change request #7?');

    // Cancel clears the target; the next request opens.
    act(() => tree.root.findByType(RevertChangeRequestDialog).props.onClose());
    act(() => ctx!.requestRevert(other));
    expect(title()).toBe('Revert change request #8?');
  });
});
