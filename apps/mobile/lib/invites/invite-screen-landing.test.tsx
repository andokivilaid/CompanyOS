/**
 * Where the invite screen (app/invites/[id].tsx) lands. Real: the screen, the
 * SDK, TanStack Query and expo-router's navigator, so a stack move the router
 * refuses leaves the invite on top, as on a device. Stubbed: native views, the
 * network, auth.
 */
import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { configureKortix } from '@kortix/sdk';
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { mockGraph } from '@/lib/testing/mock-graph';
import { loadRealNavigator } from '@/lib/testing/real-navigator';
import { useCurrentAccountStore } from '@/stores/current-account-store';

type Props = Record<string, unknown> & { children?: React.ReactNode };
const host =
  (name: string) =>
  ({ children, ...props }: Props) =>
    React.createElement(name, props, children);

const ACCOUNT = { account_id: 'account-new', name: 'Joined account' };
const INVITE = {
  invite_id: 'invite-1',
  account_id: ACCOUNT.account_id,
  account_name: ACCOUNT.name,
  email_matches_caller: true,
  accepted_at: null,
  expired: false,
  initial_role: 'member',
  projects: [],
};
const ROUTES = ['index', 'projects/index', 'projects/[id]', 'invites/[id]'];

let real: Awaited<ReturnType<typeof loadRealNavigator>>;
let InviteScreen: React.ComponentType;
let tree: ReactTestRenderer;
let queryClient: QueryClient;
let navigation: { canGoBack: () => boolean };
/** The root stack's route names: the first render, then one entry per committed change. */
let commits: string[][] = [];
const onCommit = (names: string[]) => { commits.push(names); };

beforeAll(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, __DEV__: true });
  // Query updates reach the screen in the same turn, so no test waits on a timer.
  notifyManager.setScheduler(queueMicrotask);
  const reactNative = { Platform: { OS: 'android' }, View: host('View'), ScrollView: host('ScrollView') };
  mock.module('react-native', () => reactNative);
  real = await loadRealNavigator();
  await mockGraph(
    ['@/app/invites/[id]'],
    ['@kortix/sdk', '@tanstack/react-query', 'lib/accounts/accounts-client', 'lib/projects/projects-client', 'lib/invites/hooks', 'lib/invites/invite-landing', 'lib/share-link', 'stores/current-account-store'],
    {
      'react-native': reactNative,
      'expo-router': {
        useLocalSearchParams: () => real.Navigator.useRoute().params ?? {},
        useRouter: () => ({}),
      },
      'expo-router/react-navigation': { ...real.Navigator },
      'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
      'components/ui/text': { Text: host('Text') },
      'components/ui/button': { Button: host('Button') },
      'components/kortix/toast-provider': { useToast: () => ({ error() {} }) },
      'lib/projects/hooks': {
        projectKeys: { accounts: ['accounts'], projects: (accountId: string) => ['projects', accountId] },
      },
      'lib/haptics': { haptics: { success() {} } },
      'lib/logger': { log: { log() {} } },
      'hooks/useSignOutAndRoute': { useSignOutAndRoute: () => ({ signingOut: false }) },
      contexts: {
        useAuthContext: () => ({ user: { email: 'me@example.test' }, isAuthenticated: true, mfaRequired: false }),
        useLanguage: () => ({ t: (_key: string, fallback: string) => fallback }),
      },
    }
  );
  ({ default: InviteScreen } = await import('../../app/invites/[id]'));
});
afterEach(async () => {
  await act(async () => tree.unmount());
  queryClient.clear();
});

/** The route on top, with the params it landed on. */
function Landed() {
  const { name, params } = real.Navigator.useRoute();
  navigation = real.Navigator.useNavigation();
  return React.createElement('landed', { name, params });
}

type Server = { invite?: object; granted?: string[]; projects?: string[] };

/** Open the invite over `under`, against a server that holds `projects`. */
async function openInvite({ invite = {}, granted = [], projects = [] }: Server, under: string[] = ['index']) {
  const answers: Record<string, unknown> = {
    'GET /invites/invite-1': { ...INVITE, ...invite },
    'POST /invites/invite-1/accept': {
      account_id: ACCOUNT.account_id,
      bootstrap_grants_applied: granted.map((project_id) => ({ project_id, role: 'member' })),
    },
    'GET /accounts': [ACCOUNT],
    'GET /projects': projects.map((project_id) => ({ project_id, account_id: ACCOUNT.account_id, name: project_id })),
  };
  configureKortix({
    backendUrl: 'https://backend.example.test/v1',
    getToken: async () => 'token',
    fetch: async (input, init) => {
      const key = `${init?.method ?? 'GET'} ${new URL(String(input)).pathname.replace('/v1', '')}`;
      return key in answers ? Response.json(answers[key]) : new Response(`No answer for ${key}`, { status: 404 });
    },
  });
  useCurrentAccountStore.getState().reset();
  queryClient = new QueryClient();
  commits = [];
  const names = [...under, 'invites/[id]'];
  const { Screen } = real.Navigator.createNavigatorFactory(() => null)();
  await act(async () => {
    tree = create(
      <QueryClientProvider client={queryClient}>
        <real.Root
          initialState={{
            stale: false,
            key: 'navigator:root',
            routeKeySeq: names.length,
            index: names.length - 1,
            routeNames: ROUTES,
            routes: names.map((name, seq) => ({
              key: `${name}:${seq}`,
              name,
              params: { id: name === 'invites/[id]' ? 'invite-1' : 'p-current' },
            })),
          }}>
          <real.Stack onCommit={onCommit}>
            {ROUTES.map((name) => (
              <Screen key={name} name={name} component={name === 'invites/[id]' ? InviteScreen : Landed} />
            ))}
          </real.Stack>
        </real.Root>
      </QueryClientProvider>
    );
  });
}

const settle = () => act(async () => { for (let count = 0; count < 20; count++) await new Promise(setImmediate); });
const accept = async () => {
  await settle();
  const [button] = tree.root.findAll(
    (node) => String(node.type) === 'Button' && node.findAllByProps({ children: 'Accept invite' }).length > 0
  );
  await act(async () => button.props.onPress());
  await settle();
};
const landed = () => tree.root.findAll((node) => String(node.type) === 'landed').map((node) => node.props);

/** One move to exactly one screen, so Back has no invite to return to. */
const expectLanding = (name: string, params?: object) => {
  expect(commits.slice(1)).toEqual([[name]]);
  expect(landed()).toEqual([{ name, params }]);
  expect(navigation.canGoBack()).toBe(false);
  expect(useCurrentAccountStore.getState().selectedAccountId).toBe(ACCOUNT.account_id);
};

test('an accepted invite opens the workspace it grants, with no invite under it', async () => {
  await openInvite({ granted: ['p-granted'], projects: ['p-first', 'p-granted'] });
  await accept();
  expectLanding('projects/[id]', { id: 'p-granted' });
});

test('from another workspace, the accepted one replaces it', async () => {
  await openInvite({ granted: ['p-granted'] }, ['projects/[id]']);
  await accept();
  expectLanding('projects/[id]', { id: 'p-granted' });
});

test('an invite that names no workspace opens the first one of the joined account', async () => {
  await openInvite({ projects: ['p-first'] });
  await accept();
  expectLanding('projects/[id]', { id: 'p-first' });
});

test('an invite with no workspace to open lands on the workspace list', async () => {
  await openInvite({});
  await accept();
  expectLanding('projects/index');
});

test('an invite accepted before lands at once', async () => {
  await openInvite({ invite: { accepted_at: '2026-01-01T00:00:00Z', projects: [{ project_id: 'p-named' }] } });
  await settle();
  expectLanding('projects/[id]', { id: 'p-named' });
});
