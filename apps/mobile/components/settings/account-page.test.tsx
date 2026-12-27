import { afterEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { mockGraph } from '@/lib/testing/mock-graph';

const host = ({ children, ...props }: { children?: React.ReactNode }) =>
  React.createElement('host', props, children);
let opened = 0;
await mockGraph(['@/components/settings/AccountPage'], [], {
  'react-native': { View: host, Pressable: host },
  'expo-router': { useRouter: () => ({ push() {} }) },
  nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
  contexts: {
    useAuthContext: () => ({ user: null, signOut() {}, isSigningOut: false }),
    useLanguage: () => ({
      t: (_key: string, fallback: string) => fallback,
      availableLanguages: [],
      currentLanguage: 'en',
    }),
  },
  'hooks/useActiveAccount': {
    useActiveAccount: () => ({ account: { account_id: 'synthetic-account' } }),
  },
  'hooks/useActivePlanName': { useActivePlanName: () => 'Free' },
  'hooks/useProfileEditor': {
    useProfileEditor: () => ({ displayName: 'Synthetic viewer', email: '', avatarUrl: null }),
  },
  'hooks/useAccountDeletion': { useAccountDeletionStatus: () => ({ data: { supported: false } }) },
  'stores/genui-store': { useGenuiStore: () => false },
  'components/kortix/settings-list': {
    SettingsHeader: host,
    SettingsPage: host,
    SettingsGroup: host,
    SettingsRow: host,
    AppearanceRow: host,
  },
  'components/kortix/switch': { Switch: host },
  'components/ui/text': { Text: host },
  'components/kortix/avatar': { Avatar: host },
  'components/settings/EditProfileSheet': { EditProfileSheet: React.forwardRef(() => null) },
  'expo-constants': { default: { expoConfig: { version: '1.6.83' } } },
  'lib/haptics': { haptics: { tap() {} } },
});
const { AccountPage } = await import('./AccountPage');
let tree: ReactTestRenderer | undefined;
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  opened = 0;
});
test('Settings has one workspace settings entry with the workspace name as its value, no billing/member row, and no group titles', () => {
  act(() => {
    tree = create(
      <AccountPage
        presentation="project"
        projectName="Synthetic workspace"
        onOpenProjectSettings={() => {
          opened++;
        }}
      />
    );
  });
  const nodes = tree?.root.findAll((node) => typeof node.type === 'string') ?? [];
  const workspace = nodes.filter((node) => node.props.label === 'Workspace settings');
  expect(workspace).toHaveLength(1);
  expect(nodes.some((node) => node.props.label === 'Billing and members')).toBe(false);
  expect(workspace[0].props.value).toBe('Synthetic workspace');
  expect(workspace[0].props.icon).toBeDefined();
  expect(workspace[0].props.leading).toBeUndefined();
  // The header's title is the only title: no group carries one.
  expect(nodes.filter((node) => node.props.title !== undefined).map((node) => node.props.title)).toEqual(['Settings']);
  workspace[0].props.onPress();
  expect(opened).toBe(1);
});
