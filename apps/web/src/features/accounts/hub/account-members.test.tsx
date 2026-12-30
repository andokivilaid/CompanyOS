// The Members pane, mounted through the hub: which rows a bulk action reaches,
// what a partial failure leaves behind, who can remove whom, and which caches
// a membership or invite change refreshes.
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { AccountDetail, AccountInvitation, AccountMember } from '@kortix/sdk';
import type { AccessDialogProps, KebabItem } from '@kortix/ui/access/access/index';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';

const win = new Window({ url: 'http://localhost/workspaces/p1', width: 1440, height: 900 });
const globals = globalThis as Record<string, unknown>;
Object.assign(globals, {
  IS_REACT_ACT_ENVIRONMENT: true, window: win, document: win.document, navigator: win.navigator, location: win.location,
  getComputedStyle: win.getComputedStyle.bind(win),
});
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && (!(key in globals) || key.endsWith('Event'))) globals[key] = Reflect.get(win, key);
}

const member = (id: string, account_role: AccountMember['account_role']): AccountMember => ({
  user_id: id, email: `${id}@example.test`, account_role, is_super_admin: false, has_verified_mfa: true,
} as AccountMember);
const ACCOUNT = { account_id: 'acc', name: 'Synthetic Co', project_count: 1, workspace_id: 'p1', mfa_required: false } as AccountDetail;
const INVITE = {
  invite_id: 'inv1', email: 'invited@example.test', initial_role: 'member', expires_at: '2030-01-01T00:00:00Z',
  invite_url: 'https://app.example.test/invite/1',
} as AccountInvitation;

let members: AccountMember[] = [];
let membersError: Error | null = null;
let memberReads = 0;
let accountLoads: Promise<void> | undefined;
let refuseRemoval = new Set<string>();
let removed: string[] = [];
let toasts: string[] = [];
let dialogs = new Map<string, AccessDialogProps>();

const sdk = await import('@kortix/sdk');
const access = await import('@kortix/ui/access');
const hubAccess = await import('@kortix/ui/internal/account-hub/use-account-hub-access');
const hubLocation = await import('@kortix/ui/internal/account-hub/account-hub-location');
const accountState = await import('@kortix/ui/internal/billing/index');
const auth = await import('@/features/providers/auth-provider');
const menu = await import('@kortix/ui/dropdown-menu');
const navigation = await import('next/navigation');
const toast = await import('@kortix/ui/toast');
const pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
const say = (message: string) => void toasts.push(message);

mock.module('@kortix/sdk', () => ({
  ...sdk,
  getAccount: async () => { await accountLoads; return ACCOUNT; },
  listAccountMembers: async () => {
    memberReads += 1;
    if (membersError) throw membersError;
    return members;
  },
  listAccountInvites: async () => [INVITE],
  cancelAccountInvite: async () => ({}),
  resendAccountInvite: async () => ({ email_sent: true, invite_url: INVITE.invite_url }),
  removeAccountMember: async (_accountId: string, userId: string) => {
    removed.push(userId);
    if (refuseRemoval.has(userId)) throw new Error('refused by the server');
    members = members.filter((m) => m.user_id !== userId);
    return {};
  },
}));
// The shared dialog owns its own form; the pane owns what happens after it.
mock.module('@kortix/ui/access', () => ({
  ...access,
  AccessDialog: (props: AccessDialogProps) => {
    dialogs.set(props.mode.kind, props);
    return props.open ? <div data-dialog={props.mode.kind} /> : null;
  },
}));
mock.module('@kortix/ui/internal/account-hub/use-account-hub-access', () => ({
  ...hubAccess,
  useAccountHubSection: () => ({
    canReadMembers: true, canReadRoles: true, canReadPolicies: true, canInviteMember: true, canRemoveMember: true,
    canUpdateMember: true, canManageGroupMembers: true, sectionVisible: { members: true }, activeSection: 'members',
  }),
}));
mock.module('@kortix/ui/internal/account-hub/account-hub-location', () => ({ ...hubLocation, useAccountPanelId: () => 'acc' }));
mock.module('@kortix/ui/internal/billing/index', () => ({
  ...accountState,
  useAccountState: () => ({ data: { tier: { entitlements: {} } }, isLoading: false }),
}));
mock.module('@/features/providers/auth-provider', () => ({
  ...auth,
  useAuth: () => ({ user: { id: 'self', email: 'self@example.test' }, isLoading: false }),
}));
mock.module('next/navigation', () => ({ ...navigation, useRouter: () => ({ push: say, replace: say }) }));
mock.module('@kortix/ui/toast', () => ({ ...toast, successToast: say, errorToast: say, warningToast: say, infoToast: say }));
// Every row's menu, open.
mock.module('@kortix/ui/dropdown-menu', () => ({
  ...menu, DropdownMenu: pass, DropdownMenuTrigger: () => null, DropdownMenuContent: pass, DropdownMenuSeparator: () => null,
  DropdownMenuItem: ({ children, disabled, onSelect, onClick }: Pick<KebabItem, 'disabled' | 'onSelect'> & { children?: ReactNode; onClick?: () => void }) => (
    <button type="button" data-item disabled={disabled} onClick={() => (onSelect ?? onClick)?.()}>{children}</button>
  ),
}));

const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { createRoot } = await import('react-dom/client');
// The selection bar animates in and out; happy-dom rejects a cancelled animation.
const { MotionGlobalConfig } = await import('motion/react');
MotionGlobalConfig.skipAnimations = true;
const { AccountHubSheetProvider } = await import('@kortix/ui/internal/account-hub/hub-sheet');
const { TooltipProvider } = await import('@kortix/ui/tooltip');
const { UiProvider } = await import('@kortix/ui/providers/ui-provider');
const { AccountHubContent } = await import('./account-hub-content');

let root: Root | undefined;
let refreshed: string[] = [];
const viewerId = () => 'self';
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });

beforeEach(() => {
  members = [member('self', 'owner'), member('ada', 'admin'), member('bob', 'member'), member('cleo', 'member')];
  membersError = null;
  memberReads = 0;
  accountLoads = undefined;
  refuseRemoval = new Set();
  removed = [];
  toasts = [];
  dialogs = new Map();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
});

async function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = client.invalidateQueries.bind(client);
  client.invalidateQueries = (filters, options) => {
    refreshed.push(String(filters?.queryKey?.[0]));
    return invalidate(filters, options);
  };
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root?.render(
    <QueryClientProvider client={client}>
      <UiProvider useViewerId={viewerId}>
        <TooltipProvider><AccountHubSheetProvider><AccountHubContent /></AccountHubSheetProvider></TooltipProvider>
      </UiProvider>
    </QueryClientProvider>,
  ));
  await settle();
  refreshed = [];
}

const rows = () => [...document.querySelectorAll<HTMLElement>('[role="rowgroup"] [role="row"]')];
function row(id: string): HTMLElement {
  const found = rows().find((el) => el.textContent?.includes(`${id}@example.test`));
  if (!found) throw new Error(`no row for ${id}`);
  return found;
}
const checkbox = (id: string) => row(id).querySelector<HTMLElement>('[role="checkbox"]');
const ticked = () => members.map((m) => m.user_id).filter((id) => rows().some((el) => el.textContent?.includes(`${id}@`) && el.getAttribute('aria-selected') === 'true'));
async function tick(...ids: string[]) {
  for (const id of ids) await act(async () => checkbox(id)?.click());
}
function control(label: string, scope: ParentNode = document): HTMLButtonElement {
  const found = [...scope.querySelectorAll('button')].filter((el) => el.textContent?.trim() === label).at(-1);
  if (!found) throw new Error(`no control "${label}"`);
  return found;
}
async function press(label: string, scope?: ParentNode) {
  await act(async () => control(label, scope).click());
  await settle();
}
const confirmDialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
const items = (id: string) => [...row(id).querySelectorAll<HTMLButtonElement>('[data-item]')]
  .map((el) => `${el.textContent?.trim()}${el.disabled ? ' (disabled)' : ''}`);
async function search(value: string) {
  const field = document.querySelector<HTMLInputElement>('input[placeholder="Search members"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')?.set?.call(field, value);
    field?.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const MEMBERSHIP = ['account', 'account-invites', 'account-members'];
/** What was refreshed, without the permission verdicts the SDK marks itself. */
const refreshedKeys = () => [...new Set(refreshed)].filter((key) => key.startsWith('account')).sort();

describe('bulk actions', () => {
  test('a partly refused removal keeps only the refused rows selected, and a retry sends only those', async () => {
    refuseRemoval = new Set(['bob']);
    await open();
    await tick('ada', 'bob', 'cleo');
    await press('Remove');
    await press('Remove 3', confirmDialog() ?? undefined);
    expect(removed.sort()).toEqual(['ada', 'bob', 'cleo']);
    expect(toasts).toEqual(['Removed: 2 succeeded, 1 failed. bob@example.test: refused by the server']);
    expect(refreshedKeys()).toEqual(MEMBERSHIP);
    expect(ticked()).toEqual(['bob']);
    expect(confirmDialog()).not.toBeNull();

    refuseRemoval = new Set();
    removed = [];
    await press('Remove 1', confirmDialog() ?? undefined);
    expect(removed).toEqual(['bob']);
    expect(toasts.at(-1)).toBe('Removed: 1 member');
    expect(ticked()).toEqual([]);
    expect(confirmDialog()).toBeNull();
  });

  test.each([['Change role', 'bulk-role'], ['Add to group', 'bulk-group']] as const)(
    '%s: a partial failure keeps the failed rows and the dialog, a full success clears both',
    async (action, kind) => {
      await open();
      await tick('ada', 'bob');
      await press(action);
      const dialog = () => document.querySelector(`[data-dialog="${kind}"]`);
      const mode = dialogs.get(kind)?.mode;
      expect(mode?.kind === kind ? mode.principals.map((p) => p.id) : null).toEqual(['ada', 'bob']);

      await act(async () => dialogs.get(kind)?.onDone?.({ failedPrincipalIds: ['bob'] }));
      expect(refreshedKeys()).toEqual(MEMBERSHIP);
      expect(ticked()).toEqual(['bob']);
      expect(dialog()).not.toBeNull();

      refreshed = [];
      await act(async () => dialogs.get(kind)?.onDone?.({ failedPrincipalIds: [] }));
      expect(refreshedKeys()).toEqual(MEMBERSHIP);
      expect(ticked()).toEqual([]);
      expect(dialog()).toBeNull();
    },
  );

  test('a row the search hides is not acted on, and stays selected behind it', async () => {
    await open();
    await tick('ada', 'bob');
    await search('ada');
    expect(document.body.textContent).toContain('1 selected');
    await press('Remove');
    expect(confirmDialog()?.textContent).toContain('Remove 1');
    await press('Cancel', confirmDialog() ?? undefined);
    await search('');
    expect(ticked()).toEqual(['ada', 'bob']);
    await search('ada');
    await press('Remove');
    await press('Remove 1', confirmDialog() ?? undefined);
    expect(removed).toEqual(['ada']);
  });

  test('Select all takes everyone but the viewer', async () => {
    await open();
    expect(checkbox('self')).toBeNull();
    await tick('ada');
    await press('Select all');
    expect(ticked()).toEqual(['ada', 'bob', 'cleo']);
  });
});

describe('who can go', () => {
  test('the last owner cannot leave, and nobody edits or removes themselves', async () => {
    await open();
    expect(items('self')).toEqual(['View access', 'Leave workspace (disabled)']);
    expect(items('ada')).toEqual(['Edit access', 'View access', 'Remove from workspace']);
  });

  test('with a second owner both can go', async () => {
    members = [member('self', 'owner'), member('ada', 'owner')];
    await open();
    expect(items('self')).toContain('Leave workspace');
    expect(items('ada')).toContain('Remove from workspace');
  });

  test('another person who is the last owner cannot be removed', async () => {
    members = [member('self', 'admin'), member('ada', 'owner')];
    await open();
    expect(items('ada')).toContain('Remove from workspace (disabled)');
    expect(items('self')).toContain('Leave workspace');
  });

  test('removing one person drops the row and refreshes the membership caches', async () => {
    await open();
    await press('Remove from workspace', row('bob'));
    await press('Remove', confirmDialog() ?? undefined);
    expect(removed).toEqual(['bob']);
    expect(refreshedKeys()).toEqual(MEMBERSHIP);
    expect(rows().some((el) => el.textContent?.includes('bob@'))).toBe(false);
  });
});

describe('invites and the member list', () => {
  test('a sent invite refreshes the membership caches; cancel and resend only the invites', async () => {
    await open();
    await press('Invite');
    await act(async () => dialogs.get('grant')?.onDone?.({ failedPrincipalIds: [] }));
    expect(refreshedKeys()).toEqual(MEMBERSHIP);

    refreshed = [];
    await press('Resend invite', row('invited'));
    expect(refreshed).toEqual(['account-invites']);
    await press('Cancel invite', row('invited'));
    refreshed = [];
    await press('Cancel invite', confirmDialog() ?? undefined);
    expect(refreshed).toEqual(['account-invites']);
  });

  test('the list is read beside the account, not after it, and once', async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    accountLoads = promise;
    await open();
    expect(rows()).toHaveLength(0);
    expect(memberReads).toBe(1);
    resolve();
    await settle();
    expect(row('ada')).toBeDefined();
    expect(memberReads).toBe(1);
  });

  test('a failed read shows the error instead of a table, and Retry reads again', async () => {
    membersError = new Error('members are unavailable');
    await open();
    expect(document.body.textContent).toContain('Failed to load members');
    expect(document.body.textContent).toContain('members are unavailable');
    expect(rows()).toHaveLength(0);
    membersError = null;
    const before = memberReads;
    await press('Retry');
    expect(memberReads).toBe(before + 1);
    expect(row('ada')).toBeDefined();
  });
});
