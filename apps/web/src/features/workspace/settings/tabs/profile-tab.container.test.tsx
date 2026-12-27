import { afterEach, describe, expect, jest, mock, test } from 'bun:test';
import { createElement, type ReactNode } from 'react';
import { configureKortix, type PersonDeletionPlan } from '@kortix/sdk';
import type { ReactTestInstance } from 'react-test-renderer';
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, create } from 'react-test-renderer';
import * as realModal from '@kortix/ui/modal';
import { ConfirmDialog } from '@kortix/ui/confirm-dialog';

/**
 * The Delete-account dialog's own state contract (KRTX-1403): the
 * confirmation input starts empty on every open, whichever path closed it
 * last. The state lives in the container's open handler, so this drives
 * `ProfileTab` — with the portal-based `Modal` replaced by a flat stand-in
 * (the app's Bun tests have no DOM; the same handling as
 * `legacy-subagent-chat.test.tsx`) and the container's data
 * hooks mocked to static answers. Asserts the controlled input's `value`,
 * which is what the confirm button is gated on. The dialog's copy is pinned
 * by `profile-tab.test.tsx`.
 */

const updateUser = mock(async (_attributes: { data: Record<string, unknown> }) => ({ error: null }));
const getUser = async () => ({
  data: { user: { id: 'synthetic-user', user_metadata: {} } },
  error: null,
});

mock.module('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: {
      getUser,
      getSession: async () => ({ data: { session: { access_token: 'synthetic-browser-session' } } }),
      updateUser,
    },
  }),
}));
mock.module('@kortix/ui/toast', () => ({ successToast: () => {}, errorToast: () => {} }));
mock.module('@/lib/config', () => ({ isBillingEnabled: () => true }));
/** The deletion-status hook's answer, mutable per test. The dialog test
 *  mounts with the supported answer; the fail-closed test swaps in the error
 *  shape — `data` undefined, `isError` set, the exact state a useQuery leaves
 *  behind when the fetch rejects — and restores it afterwards. */
let deletionStatusAnswer: {
  data?: { has_pending_deletion: boolean; deletion_scheduled_for: string | null; supported: boolean };
  isLoading: boolean;
  isError: boolean;
  fetchStatus?: 'fetching' | 'paused' | 'idle';
  errorUpdatedAt?: number;
  dataUpdatedAt?: number;
  refetch: () => void;
} = {
  data: { has_pending_deletion: false, deletion_scheduled_for: null, supported: true },
  isLoading: false,
  isError: false,
  refetch: () => {},
};

const requestDeletionAction = mock(async (_reason?: string) => ({}));
const immediateDeletionAction = mock(async () => ({}));
const cancelDeletionAction = mock(async () => ({}));

mock.module('@/hooks/account/use-account-deletion', () => ({
  useAccountDeletionStatus: () => deletionStatusAnswer,
  useRequestAccountDeletion: () => ({ mutateAsync: requestDeletionAction, isPending: false }),
  useDeleteAccountImmediately: () => ({ mutateAsync: immediateDeletionAction, isPending: false }),
  useCancelAccountDeletion: () => ({ mutateAsync: cancelDeletionAction, isPending: false }),
}));
// The real exports, so a new one (ModalClose, ModalContentInner, …) never breaks the mock;
// only the portal-based parts are replaced.
const uiModalMock = () => ({
  ...realModal,
  Modal: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div>{children}</div> : null,
  ModalBody: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ModalContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ModalFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ModalHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ModalTitle: ({ children }: { children: ReactNode }) => <div>{children}</div>,
});
mock.module('@kortix/ui/modal', uiModalMock);
/** The account list, mutable per test: no answer by default; the
 *  no-workspace test answers an empty list (Workspaces D3: nothing is created
 *  at sign-up). */
let accountsListAnswer: { isSuccess: boolean; data?: Array<{ account_id: string }> } = { isSuccess: false };
mock.module('@kortix/ui/internal/hooks/account/use-accounts-list', () => ({
  useAccountsList: () => accountsListAnswer,
}));
const uiRadioGroupMock = () => ({
  RadioGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  RadioGroupItem: () => <div />,
});
mock.module('@kortix/ui/radio-group', uiRadioGroupMock);

// The container reads `t('key')` and `t.raw('key')`. Returning the key's last
// segment keeps the trigger findable by its label without loading the
// translation catalogs.
const translate = (key: string) => key.split('.').pop() || key;
mock.module('@/i18n/use-translations', () => ({
  useLocale: () => 'en',
  useTranslations: () => Object.assign(
    (key: string, values?: Record<string, string | number>) =>
      key.endsWith('members') ? `${values?.count} members` : translate(key),
    { raw: translate },
  ),
}));

const { ProfileTab } = await import('./profile-tab');

async function mountTab() {
  const { ProfileTab } = await import('./profile-tab');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(QueryClientProvider, { client }, createElement(ProfileTab)));
  });
  if (!renderer) throw new Error('ProfileTab did not mount');
  return { renderer, client };
}

const confirmInput = (root: ReactTestInstance) =>
  root.findAll((n) => n.props.id === 'profile-delete-confirm')[0];

describe('ProfileTab — the delete dialog opens fresh', () => {
  test('the confirmation input starts empty on every open', async () => {
    const { renderer, client } = await mountTab();
    try {
      const root = renderer.root;
      const trigger = root.findAll(
        (n) =>
          n.props.className?.includes?.('text-destructive') &&
          n.children.length === 1 &&
          n.children[0] === 'deleteAccount',
      )[0];
      expect(trigger).toBeDefined();

      // First open: type the word, then close through the modal's generic
      // dismissal path (the one Escape and the backdrop click take).
      await act(async () => trigger.props.onClick());
      const typed = confirmInput(root);
      expect(typed).toBeDefined();
      await act(async () => typed.props.onChange({ target: { value: 'delete' } }));
      expect(confirmInput(root).props.value).toBe('delete');
      const modal = root.findAll((n) => n.props.onOpenChange !== undefined)[0];
      await act(async () => modal.props.onOpenChange(false));

      // Second open: the field is empty again — the word cannot leak in.
      await act(async () => trigger.props.onClick());
      expect(confirmInput(root).props.value).toBe('');
    } finally {
      await act(async () => renderer.unmount());
      client.clear();
    }
  });
});

/**
 * KRTX-2177: the Delete-account gate must fail closed. A destructive-action
 * gate that derives "supported" from "not loading" arms the dialog whenever
 * the status check ERRORS (useQuery leaves `data` undefined and `isLoading`
 * false on a rejected fetch), so the confirm then fires against an endpoint
 * of unknown state. The characterization: with the query in the error state
 * the row shows no destructive affordance at all — it says the check failed
 * and offers Retry, and the dialog never mounts. Assertions use
 * `toHaveLength`, never `toEqual` on ReactTestInstance arrays: their internal
 * links are circular and hang the deep comparator.
 */
describe('ProfileTab — a failed deletion-status check fails closed', () => {
  test('renders no destructive affordance and offers Retry', async () => {
    const refetchCalls: number[] = [];
    const success = deletionStatusAnswer;
    deletionStatusAnswer = {
      data: undefined,
      isLoading: false,
      isError: true,
      refetch: () => refetchCalls.push(1),
    };
    const { renderer, client } = await mountTab();
    try {
      const root = renderer.root;
      // No destructive trigger anywhere in the pane, and no dialog body —
      // `accountDeletionSupported` must not have been invented from "not
      // loading". The class check is token-precise: every row wrapper carries
      // the `data-[invalid=true]:text-destructive` variant, which a plain
      // substring match would count as a hit.
      const destructive = root.findAll((n) =>
        /(?:^|\s)text-destructive(?:\s|$)/.test(String(n.props.className ?? '')),
      );
      expect(destructive).toHaveLength(0);
      const dialogInput = root.findAll((n) => n.props.id === 'profile-delete-confirm');
      expect(dialogInput).toHaveLength(0);
      // The row states the check failed instead of claiming a definitive
      // answer it does not have.
      const failedCopy = root.findAll(
        (n) => n.children.length === 1 && n.children[0] === 'deletionStatusCheckFailed',
      );
      expect(failedCopy).not.toHaveLength(0);
      // Retry refetches the status — the recovery path.
      const retry = root.findAll(
        (n) => n.children.length === 1 && n.children[0] === 'retry' && n.props.onClick,
      )[0];
      expect(retry).toBeDefined();
      await act(async () => retry.props.onClick());
      expect(refetchCalls).toEqual([1]);
    } finally {
      deletionStatusAnswer = success;
      await act(async () => renderer.unmount());
      client.clear();
    }
  });

  /** Found live on the local stack: query-core clears the error of a data-less
   *  query the moment a retry starts (fetchState → `status: 'pending'`), so a
   *  bare `isError` flag flips false mid-retry and the row flashes the
   *  definitive "isn't available on this deployment" claim. While a retry is
   *  in flight after a failure — `fetchStatus: 'fetching'` with
   *  `errorUpdatedAt > dataUpdatedAt` — the failed row must hold. */
  test.each(['fetching', 'paused'] as const)('keeps the failed row while a retry is %s', async (fetchStatus) => {
    const success = deletionStatusAnswer;
    deletionStatusAnswer = {
      data: undefined,
      isLoading: false,
      isError: false,
      fetchStatus,
      errorUpdatedAt: 5,
      dataUpdatedAt: 0,
      refetch: () => {},
    };
    const { renderer, client } = await mountTab();
    try {
      const root = renderer.root;
      const destructive = root.findAll((n) =>
        /(?:^|\s)text-destructive(?:\s|$)/.test(String(n.props.className ?? '')),
      );
      expect(destructive).toHaveLength(0);
      const failedCopy = root.findAll(
        (n) => n.children.length === 1 && n.children[0] === 'deletionStatusCheckFailed',
      );
      expect(failedCopy).not.toHaveLength(0);
      const retry = root.findAll(
        (n) => n.children.length === 1 && n.children[0] === 'retry' && n.props.onClick,
      )[0];
      expect(retry).toBeDefined();
    } finally {
      deletionStatusAnswer = success;
      await act(async () => renderer.unmount());
      client.clear();
    }
  });

  /** A failed REFETCH on a query that still holds data must not swallow the
   *  row's real state: query-core keeps the previous answer on a failed
   *  refetch, so a user with a scheduled deletion would otherwise see the
   *  failed row (and lose the schedule + cancel control) over a network
   *  blip. The failed shape is for an UNKNOWN answer only — no data. */
  test('a stale answer with a failed refetch keeps the armed row', async () => {
    const success = deletionStatusAnswer;
    deletionStatusAnswer = {
      data: { has_pending_deletion: true, deletion_scheduled_for: '2026-11-01T00:00:00.000Z', supported: true },
      isLoading: false,
      isError: true,
      fetchStatus: 'fetching',
      errorUpdatedAt: 5,
      dataUpdatedAt: 4,
      refetch: () => {},
    };
    const { renderer, client } = await mountTab();
    try {
      const root = renderer.root;
      const failedCopy = root.findAll(
        (n) => n.children.length === 1 && n.children[0] === 'deletionStatusCheckFailed',
      );
      expect(failedCopy).toHaveLength(0);
      const retry = root.findAll(
        (n) => n.children.length === 1 && n.children[0] === 'retry' && n.props.onClick,
      );
      expect(retry).toHaveLength(0);
      const scheduled = root.findAll(
        (n) =>
          n.children.length === 1 &&
          typeof n.children[0] === 'string' &&
          n.children[0].startsWith('scheduledForDeletionOn'),
      );
      expect(scheduled).not.toHaveLength(0);
    } finally {
      deletionStatusAnswer = success;
      await act(async () => renderer.unmount());
      client.clear();
    }
  });
});

describe('ProfileTab — deletion date before consent', () => {
  test('shows the date fourteen days after opening, including a month boundary', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-25T12:00:00Z'));
    const { renderer, client } = await mountTab();
    try {
      const root = renderer.root;
      const trigger = root.findAll(
        (n) =>
          n.props.className?.includes?.('text-destructive') &&
          n.children.length === 1 &&
          n.children[0] === 'deleteAccount',
      )[0];
      await act(async () => trigger.props.onClick());
      const text = () => JSON.stringify(renderer.toJSON());
      expect(text()).toContain('February 8, 2026');
      expect(confirmInput(root).props.value).toBe('');
      const choice = root.findAll((n) => n.props.onValueChange)[0];
      await act(async () => choice.props.onValueChange('immediate'));
      expect(text()).not.toContain('February 8, 2026');
      const modal = root.findAll((n) => n.props.onOpenChange)[0];
      await act(async () => modal.props.onOpenChange(false));
      jest.setSystemTime(new Date('2026-02-01T12:00:00Z'));
      await act(async () => trigger.props.onClick());
      expect(text()).toContain('February 15, 2026');
      expect(text()).not.toContain('February 8, 2026');
    } finally {
      await act(async () => renderer.unmount());
      client.clear();
      jest.useRealTimers();
    }
  });
});

test('avatar upload sends the image through the authenticated API and saves the returned URL', async () => {
  const { renderer, client } = await mountTab();
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const publicUrl = 'https://storage.example.test/avatar.png?v=synthetic';
  const originalBackend = process.env.BACKEND_URL;
  process.env.BACKEND_URL = 'https://avatar-api.example.test/v1';
  URL.createObjectURL = () => 'blob:synthetic-avatar';
  URL.revokeObjectURL = () => {};
  updateUser.mockClear();
  const fetchAvatar = jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ publicUrl }));
  try {
    const file = new File(['synthetic-image'], 'avatar.png', { type: 'image/png' });
    await act(async () => {
      renderer.root.findByProps({ type: 'file' }).props.onChange({ target: { files: [file], value: '' } });
    });
    expect(fetchAvatar).toHaveBeenCalledTimes(1);
    const [url, request] = fetchAvatar.mock.calls[0] ?? [];
    expect(url).toBe('https://avatar-api.example.test/v1/auth/avatar');
    expect(request?.method).toBe('PUT');
    expect(new Headers(request?.headers).get('authorization')).toBe('Bearer synthetic-browser-session');
    expect(new Headers(request?.headers).get('content-type')).toBe('application/octet-stream');
    expect(await new Response(request?.body).text()).toBe('synthetic-image');
    expect(updateUser).toHaveBeenCalledWith({ data: { avatar_url: publicUrl } });
  } finally {
    fetchAvatar.mockRestore();
    if (originalBackend === undefined) delete process.env.BACKEND_URL;
    else process.env.BACKEND_URL = originalBackend;
    await act(async () => renderer.unmount());
    client.clear();
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

/**
 * KRTX-4849: one Delete-account dialog whatever the account state. A person
 * with no workspace got a second variant ("Delete my login", "Delete your
 * login?", no timing choice). Both states now open the same dialog: the same
 * trigger, title and confirm label, and the same two timing options. Without
 * a workspace the grace period cannot apply (`POST /v1/account/request-deletion`
 * answers 409 `no_workspace`), so that option is disabled with the reason in
 * plain words, and "Delete immediately" is selected.
 */
describe('ProfileTab — one delete dialog whatever the account state', () => {
  let mounted: Awaited<ReturnType<typeof mountTab>> | undefined;
  afterEach(async () => {
    if (mounted) await act(async () => mounted?.renderer.unmount());
    mounted?.client.clear();
    mounted = undefined;
    accountsListAnswer = { isSuccess: false };
  });

  const openDialog = async (accounts: Array<{ account_id: string }>) => {
    accountsListAnswer = { isSuccess: true, data: accounts };
    mounted = await mountTab();
    const root = mounted.renderer.root;
    const trigger = root.findAll(
      (n) =>
        n.props.className?.includes?.('text-destructive') &&
        n.children.length === 1 &&
        typeof n.children[0] === 'string',
    )[0];
    await act(async () => trigger.props.onClick());
    const item = (value: string) =>
      root.findAll((n) => n.props.value === value && n.props.id !== undefined)[0]?.props;
    return {
      trigger: trigger.children[0],
      title: root.findAll((n) => n.props.children === 'deleteDialogTitle'),
      confirm: root.findAll((n) => n.props.variant === 'destructive' && n.props.onClick)[0].props.children,
      selected: root.findAll((n) => n.props.onValueChange !== undefined)[0]?.props.value,
      grace: item('grace-period'),
      immediate: item('immediate'),
    };
  };

  for (const [state, accounts] of [
    ['with a workspace', [{ account_id: 'synthetic-workspace' }]],
    ['with no workspace', []],
  ] as const) {
    test(`${state}: the Delete account dialog with both timing options`, async () => {
      const dialog = await openDialog([...accounts]);
      expect(dialog.trigger).toBe('deleteAccount');
      expect(dialog.title.length).toBeGreaterThan(0);
      expect(dialog.confirm).toBe('deleteAccount');
      expect(dialog.grace).toBeDefined();
      expect(dialog.immediate).toBeDefined();
    });
  }

  test('with no workspace: the grace period is disabled with the reason, Delete immediately is selected', async () => {
    const dialog = await openDialog([]);
    expect(dialog.selected).toBe('immediate');
    expect(dialog.grace?.disabled).toBe(true);
    expect(dialog.grace?.description).toBe('noWorkspaceImmediateOnly');
    expect(dialog.immediate?.disabled).toBeFalsy();
  });

  test('with a workspace: the grace period stays the selected, enabled default', async () => {
    const dialog = await openDialog([{ account_id: 'synthetic-workspace' }]);
    expect(dialog.selected).toBe('grace-period');
    expect(dialog.grace?.disabled).toBeFalsy();
    expect(dialog.grace?.description).toBe('gracePeriodDescription');
  });
});


describe('ProfileTab — deletion action outcomes', () => {
  for (const mode of ['grace-period', 'immediate'] as const) {
    for (const rejected of [false, true]) {
      test(`${mode}: ${rejected ? 'rejection keeps' : 'success closes'} the dialog`, async () => {
        const action = mode === 'immediate' ? immediateDeletionAction : requestDeletionAction;
        action.mockClear();
        if (rejected) action.mockImplementationOnce(async () => { throw new Error('synthetic rejection'); });
        const { renderer, client } = await mountTab();
        try {
          const root = renderer.root;
          const trigger = root.findAll((n) => n.props.onClick && n.props.children === 'deleteAccount')[0];
          await act(async () => trigger.props.onClick());
          const choice = root.findAll((n) => n.props.onValueChange)[0];
          await act(async () => choice.props.onValueChange(mode));
          const confirm = () => root.findAll((n) => n.props.variant === 'destructive' && n.props.onClick)[0];
          expect(confirm().props.disabled).toBe(true);
          await act(async () => confirmInput(root).props.onChange({ target: { value: 'Delete' } }));
          expect(confirm().props.disabled).toBe(true);
          await act(async () => confirmInput(root).props.onChange({ target: { value: 'delete' } }));
          expect(confirm().props.disabled).toBe(false);
          await act(async () => confirm().props.onClick());
          expect(action).toHaveBeenCalledTimes(1);
          if (mode === 'grace-period') expect(requestDeletionAction.mock.calls[0]).toEqual(['User requested deletion']);
          expect(root.findAll((n) => n.props.id === 'profile-delete-confirm').length > 0).toBe(rejected);
          if (rejected) {
            const close = root.findAll((n) => n.props.onOpenChange)[0];
            await act(async () => close.props.onOpenChange(false));
            await act(async () => trigger.props.onClick());
            expect(confirmInput(root).props.value).toBe('');
            expect(root.findAll((n) => n.props.onValueChange)[0].props.value).toBe('grace-period');
          }
        } finally {
          await act(async () => renderer.unmount());
          client.clear();
        }
      });
    }
  }
});


describe('ProfileTab — scheduled deletion cancellation', () => {
  for (const rejected of [false, true]) {
    test(`${rejected ? 'rejected' : 'successful'} cancellation preserves the dialog contract`, async () => {
      const previous = deletionStatusAnswer;
      deletionStatusAnswer = { ...previous, data: { supported: true, has_pending_deletion: true, deletion_scheduled_for: '2027-01-10T00:00:00Z' } };
      cancelDeletionAction.mockClear();
      if (rejected) cancelDeletionAction.mockImplementationOnce(async () => { throw new Error('synthetic cancellation rejection'); });
      const { renderer, client } = await mountTab();
      try {
        const root = renderer.root;
        const trigger = root.findAll((n) => n.props.onClick && n.props.children === 'keepMyAccount')[0];
        await act(async () => trigger.props.onClick());
        expect(root.findByType(ConfirmDialog).props.open).toBe(true);
        await act(async () => root.findByType(ConfirmDialog).props.onConfirm());
        expect(cancelDeletionAction).toHaveBeenCalledTimes(1);
        expect(root.findByType(ConfirmDialog).props.open).toBe(rejected);
      } finally {
        deletionStatusAnswer = previous;
        await act(async () => renderer.unmount());
        client.clear();
      }
    });
  }
});

describe('ProfileTab — live deletion-plan responses', () => {
  let mounted: Awaited<ReturnType<typeof mountTab>> | undefined;
  let requests: string[] = [];

  afterEach(async () => {
    if (mounted) await act(async () => mounted?.renderer.unmount());
    mounted?.client.clear();
    mounted = undefined;
    requests = [];
    notifyManager.setScheduler((callback) => setTimeout(callback, 0));
    configureKortix({ backendUrl: '', getToken: async () => null, fetch: globalThis.fetch });
  });

  async function openWithPlan(answer: () => Response) {
    notifyManager.setScheduler(queueMicrotask);
    configureKortix({
      backendUrl: 'https://api.example.test',
      getToken: async () => 'synthetic-token',
      fetch: Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/account/deletion-plan')) {
          requests.push(`${init?.method ?? 'GET'} ${String(input)}`);
          return answer();
        }
        return Response.json([]);
      }, { preconnect: globalThis.fetch.preconnect }),
    });
    mounted = await mountTab();
    const root = mounted.renderer.root;
    expect(requests).toHaveLength(0);
    const trigger = root.findAll((n) => n.props.onClick && n.props.children === 'deleteAccount')[0];
    await act(async () => trigger.props.onClick());
    expect(requests).toContain('GET https://api.example.test/account/deletion-plan');
    return root;
  }

  const text = (root: ReactTestInstance) => root.findAllByType('li')
    .map((node) => node.children.filter((child) => typeof child === 'string').join(''));
  const confirm = (root: ReactTestInstance) => root.findAll(
    (node) => node.props.variant === 'destructive' && node.props.onClick,
  )[0];

  test('maps served deleted/left names and blocker member counts, disabling confirmation', async () => {
    const plan: PersonDeletionPlan = {
      delete_workspaces: ['synthetic-delete'],
      leave_workspaces: ['synthetic-leave'],
      workspace_names: { 'synthetic-delete': 'Deleted workshop', 'synthetic-leave': 'Left workshop' },
      blockers: [{ workspace_id: 'synthetic-blocker', name: 'Shared workshop', member_count: 7 }],
    };
    const root = await openWithPlan(() => Response.json(plan));
    expect(text(root)).toContain('Deleted workshop');
    expect(text(root)).toContain('Left workshop');
    expect(text(root).some((line) => line.includes('Shared workshop') && line.includes('7'))).toBe(true);
    await act(async () => confirmInput(root).props.onChange({ target: { value: 'delete' } }));
    expect(confirm(root).props.disabled).toBe(true);
  });

  test('an older plan without served names falls back to workspace ids and permits confirmation', async () => {
    const plan: PersonDeletionPlan = {
      delete_workspaces: ['synthetic-delete-id'], leave_workspaces: ['synthetic-leave-id'], blockers: [],
    };
    const root = await openWithPlan(() => Response.json(plan));
    expect(text(root)).toContain('synthetic-delete-id');
    expect(text(root)).toContain('synthetic-leave-id');
    await act(async () => confirmInput(root).props.onChange({ target: { value: 'delete' } }));
    expect(confirm(root).props.disabled).toBe(false);
  });

  test('a rejected plan keeps generic consequences and the confirmation-word gate', async () => {
    const root = await openWithPlan(() => Response.json({ message: 'synthetic unavailable' }, { status: 503 }));
    expect(root.findAll((node) => node.props['data-testid'] === 'deletion-plan')).toHaveLength(0);
    expect(text(root)).toContain('agentsDeleted');
    expect(text(root)).toContain('threadsDeleted');
    expect(text(root)).toContain('billingRecordsKept');
    expect(confirm(root).props.disabled).toBe(true);
    await act(async () => confirmInput(root).props.onChange({ target: { value: 'delete' } }));
    expect(confirm(root).props.disabled).toBe(false);
  });
});
