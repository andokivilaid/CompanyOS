import { beforeEach, expect, jest, mock, test } from 'bun:test';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

let search = '';
let authLoading = false;
let loading = false;
let failed = false;
let rows: { workspaceId: string; state: string }[] = [];
let retries = 0;
const replacements: string[] = [];
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: { location: { get search() { return search; }, hash: '' } },
});

const router = { replace: (href: string) => replacements.push(href) };
mock.module('next/navigation', () => ({ useRouter: () => router }));
mock.module('@/features/providers/auth-provider', () => ({
  useAuth: () => ({ user: authLoading ? null : { id: 'synthetic-user' }, isLoading: authLoading }),
}));
mock.module('@/hooks/account/use-ensure-selected-account', () => ({ useEnsureSelectedAccount: () => {} }));
mock.module('./use-settings-account-id', () => ({ useSettingsAccountId: () => 'left-account' }));
mock.module('@/i18n/use-translations', () => ({ useTranslations: () => (key: string) => key }));
mock.module('@kortix/ui/internal/lib/onboarding/last-project-cookie', () => ({ readLastProjectId: () => null }));
mock.module('@kortix/ui/workspace/sidebar/use-workspace-list', () => ({
  useWorkspaceList: () => ({
    rows,
    loading,
    failed,
    retry: () => { retries += 1; },
    accountsQuery: { data: [{ account_id: 'acc' }], isPending: loading, isError: false },
  }),
}));
mock.module('@/components/common/route-loading', () => ({
  RouteLoadingFallback: () => createElement('p', null, 'Loading'),
}));
mock.module('@/features/workspace/project-selector/project-selector', () => ({
  ProjectSelector: () => createElement('main', null, 'Choose a workspace for pairing'),
}));
mock.module('./account-only-settings', () => ({
  AccountOnlySettings: ({ tab }: { tab: string }) => createElement('main', null, `account:${tab}`),
}));
mock.module('@kortix/ui/error-state', () => ({
  ErrorState: ({ action }: { action: React.ReactNode }) => createElement('section', null, 'error', action),
}));
const { SettingsDoor } = await import('./settings-door');

async function open(segment?: string): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => { root = create(createElement(SettingsDoor, { segment })); });
  return root;
}
const text = (root: ReactTestRenderer) => JSON.stringify(root.toJSON());

beforeEach(() => {
  search = ''; authLoading = false; loading = false; failed = false; retries = 0;
  rows = [{ workspaceId: 'w1', state: 'active' }];
  replacements.length = 0;
});

test('it waits for the person and their workspaces, then forwards', async () => {
  loading = true;
  const root = await open('chrome');
  expect(text(root)).toContain('Loading');
  expect(replacements).toEqual([]);
  loading = false;
  await act(async () => { root.update(createElement(SettingsDoor, { segment: 'chrome' })); });
  expect(replacements).toEqual(['/workspaces/w1/settings/connect']);
  expect(text(root)).toContain('Loading');
  await act(async () => { root.unmount(); });
});

test('a workspace that is being deleted is not a place to open settings', async () => {
  rows = [{ workspaceId: 'w1', state: 'deleting' }];
  const root = await open('security');
  expect(text(root)).toContain('account:security');
  expect(replacements).toEqual([]);
  await act(async () => { root.unmount(); });
});

test('an account link is left to the account router', async () => {
  search = '?accountId=acc&accountTab=members';
  const root = await open();
  expect(replacements).toEqual([]);
  await act(async () => { root.unmount(); });
});

test('a failed list shows a retry, never a blank page', async () => {
  failed = true;
  const root = await open('profile');
  expect(text(root)).toContain('error');
  await act(async () => { root.root.findByType('button').props.onClick(); });
  expect(retries).toBe(1);
  await act(async () => { root.unmount(); });
});

test('a dropped redirect is sent again until the page goes', async () => {
  jest.useFakeTimers();
  try {
    const root = await open('profile');
    await act(async () => { jest.advanceTimersByTime(3000); });
    expect(replacements).toEqual(['/workspaces/w1/settings/account', '/workspaces/w1/settings/account']);
    await act(async () => { root.unmount(); });
    jest.advanceTimersByTime(9000);
    expect(replacements).toHaveLength(2);
  } finally {
    jest.useRealTimers();
  }
});
