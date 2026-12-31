import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host =
  (name: string) =>
  ({ children, ...props }: HostProps) =>
    React.createElement(name, props, children);

const platform = { OS: 'android' };
let accountStateQuery: {
  data: any;
  isLoading: boolean;
  isError: boolean;
  refetch: () => Promise<void>;
};
let activeAccount = { account: { account_id: 'acc-1' }, isLoading: false };
let openExternalCalls = 0;
let openExternalImpl: () => Promise<void> = async () => {};
let refetchCalls = 0;

mock.module('react-native', () => ({
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  Platform: platform,
  View: host('view'),
}));
mock.module('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
mock.module('@/lib/icons', () => ({
  ArrowUpRightIcon: host('arrow'),
  CheckIcon: host('check'),
  SparkleIcon: host('sparkle'),
  RocketIcon: host('rocket'),
  BuildingsIcon: host('buildings'),
}));
mock.module('@/components/ui/button', () => ({ Button: host('button') }));
mock.module('@/components/ui/icon', () => ({ Icon: host('icon') }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: host('loader') }));
mock.module('@/components/kortix/settings-list', () => ({
  SettingsGroup: host('group'),
  SettingsHeader: host('header'),
  SettingsPage: host('page'),
  SettingsRow: host('row'),
}));
mock.module('@/components/kortix/toast-provider', () => ({
  useToast: () => ({ error: () => {} }),
}));
mock.module('@/contexts', () => ({
  useLanguage: () => ({
    t: (_key: string, opts?: string | { defaultValue?: string; plan?: string }) => {
      if (typeof opts === 'string') return opts;
      return (opts?.defaultValue ?? _key).replace('{{plan}}', opts?.plan ?? '');
    },
  }),
}));
mock.module('@/hooks/useActiveAccount', () => ({
  useActiveAccount: () => activeAccount,
}));
mock.module('@/lib/billing/hooks', () => ({
  useAccountState: () => accountStateQuery,
}));
mock.module('@/lib/billing/checkout', () => ({
  openExternalUrl: () => {
    openExternalCalls += 1;
    return openExternalImpl();
  },
}));
mock.module('@/lib/billing/pricing', () => ({
  PRICING_PLANS: [
    { id: 'free', name: 'Free', price: '$0', icon: host('icon'), features: ['Free feature'] },
    { id: 'credits', name: 'Credits', price: '$20/mo', icon: host('icon'), features: ['Credits feature'] },
  ],
}));
mock.module('@/lib/billing/web-links', () => ({
  getWebBillingUrl: () => 'https://kortix.com/billing',
  getWebContactSalesUrl: () => 'https://kortix.com/contact',
}));
mock.module('@/lib/haptics', () => ({
  haptics: { tap: () => {}, medium: () => {}, selection: () => {} },
}));

let PlanPage: typeof import('./PlanPage').PlanPage;
let tree: ReactTestRenderer | undefined;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ PlanPage } = await import('./PlanPage'));
});

beforeEach(() => {
  platform.OS = 'android';
  openExternalCalls = 0;
  openExternalImpl = async () => {};
  refetchCalls = 0;
  activeAccount = { account: { account_id: 'acc-1' }, isLoading: false };
  accountStateQuery = {
    data: {
      plan: { tier: 'free', label: 'Free' },
      permissions: { can_manage_billing: true },
    },
    isLoading: false,
    isError: false,
    refetch: async () => {
      refetchCalls += 1;
    },
  };
});

afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
});

const render = () => act(() => void (tree = create(<PlanPage visible />)));

describe('PlanPage', () => {
  test('on iOS hides prices and external checkout CTA (App Store 3.1.1)', () => {
    platform.OS = 'ios';
    render();
    const rows = tree!.root.findAllByType('row' as never);
    expect(rows.some((r) => r.props.value === '$20/mo')).toBe(false);
    expect(tree!.root.findAllByType('button' as never)).toHaveLength(0);
  });

  test('renders a loader while account state is loading instead of disabled ask-owner CTA', () => {
    accountStateQuery = { ...accountStateQuery, data: undefined, isLoading: true };
    render();
    expect(tree!.root.findAllByType('loader' as never)).toHaveLength(1);
    expect(tree!.root.findAllByType('button' as never)).toHaveLength(0);
  });

  test('renders retry UI when account state fails to load', async () => {
    accountStateQuery = { ...accountStateQuery, data: undefined, isError: true };
    render();
    const buttons = tree!.root.findAllByType('button' as never);
    expect(buttons).toHaveLength(1);
    await act(async () => buttons[0].props.onPress());
    expect(refetchCalls).toBe(1);
  });

  test('prevents duplicate external browser launches on rapid double tap', async () => {
    let finish: () => void = () => {};
    openExternalImpl = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      });
    render();
    const btn = tree!.root.findByType('button' as never);
    await act(async () => {
      btn.props.onPress();
      btn.props.onPress();
    });
    expect(openExternalCalls).toBe(1);
    await act(async () => finish());
  });
});
