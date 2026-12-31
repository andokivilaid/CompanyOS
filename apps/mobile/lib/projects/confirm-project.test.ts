import { beforeEach, expect, mock, test } from 'bun:test';

let selected: string | null = null;
let byUser: Record<string, string> = {};
let accounts: Array<{ account_id: string }> = [];
let projects: () => Promise<Array<{ project_id: string }>> = async () => [];
const fetched: Array<{ staleTime?: number }> = [];

mock.module('expo-router', () => ({ useRouter: () => ({}) }));
mock.module('@/lib/logger', () => ({ log: { log() {}, warn() {} } }));
mock.module('@/lib/projects/hooks', () => ({ projectKeys: { accounts: ['accounts'], projects: (id: string) => ['projects', id] } }));
mock.module('@/lib/projects/projects-client', () => ({ listAccounts: async () => accounts, listProjectsForAccount: () => projects() }));
mock.module('@/stores/current-account-store', () => ({
  useCurrentAccountStore: { getState: () => ({ selectedAccountId: selected, setSelectedAccountId: (id: string) => { selected = id; } }) },
}));
mock.module('@/stores/last-project-store', () => ({
  useLastProjectStore: { getState: () => ({ byUser, forget: (id: string) => { delete byUser[id]; } }) },
}));

const { confirmProject } = await import('./confirm-project');
const replaced: string[] = [];
const run = (fresh?: boolean) =>
  confirmProject({
    queryClient: { fetchQuery: (options: { queryFn: () => unknown; staleTime?: number }) => { fetched.push(options); return options.queryFn(); } } as never,
    router: { replace: (to: string) => { replaced.push(to); } } as never,
    userId: 'u',
    projectId: 'p-gone',
    fresh,
  });

beforeEach(() => {
  selected = null;
  byUser = { u: 'p-gone' };
  accounts = [{ account_id: 'a' }];
  projects = async () => [{ project_id: 'p-other' }];
  replaced.length = 0;
  fetched.length = 0;
});

test('a workspace no list holds is forgotten and the start screen opens', async () => {
  expect(await run(true)).toBe(true);
  expect(replaced).toEqual(['/']);
  expect(byUser).toEqual({});
  // The kept list can still name it: a refused workspace asks the server.
  expect(fetched.map((options) => options.staleTime)).toEqual([0, 0]);
});

test('a workspace still listed stays open: a passing refusal never loops through the start screen', async () => {
  projects = async () => [{ project_id: 'p-gone' }];
  expect(await run(true)).toBe(false);
  expect(replaced).toEqual([]);
  expect(selected).toBe('a');
});

test('a failed list, or a switch in the meantime, changes nothing', async () => {
  projects = async () => { throw new Error('offline'); };
  expect(await run()).toBe(false);
  projects = async () => { byUser.u = 'p-new'; return []; };
  expect(await run()).toBe(false);
  expect(replaced).toEqual([]);
  expect(byUser).toEqual({ u: 'p-new' });
});
