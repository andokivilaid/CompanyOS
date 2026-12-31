import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import { SUPPORTED_LOCALES } from '@/lib/utils/locale-config';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host =
  (name: string) =>
  ({ children, ...props }: HostProps) =>
    React.createElement(name, props, children);
const none = () => null;

const replaced: string[] = [];
const updated: string[] = [];
const toastSuccess: string[] = [];
const toastErrors: string[] = [];
let updateAnswer: () => Promise<unknown> = async () => ({ success: true });
let signOutCalls = 0;
let signOutResult = true;

mock.module('react-native', () => ({
  View: host('view'),
  ScrollView: host('scroll'),
  StyleSheet: { hairlineWidth: 1 },
  BackHandler: { addEventListener: () => ({ remove: none }) },
}));
mock.module('expo-router', () => ({
  Stack: { Screen: none },
  useRouter: () => ({ replace: (href: string) => replaced.push(href) }),
}));
mock.module('expo-status-bar', () => ({ StatusBar: none }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
mock.module('react-native-keyboard-controller', () => ({
  KeyboardAvoidingView: host('view'),
}));
mock.module('@/components/kortix/liquid-glass', () => ({ GlassButtons: host('glass') }));
mock.module('@/components/kortix/pill-input', () => ({ PillInput: host('input') }));
mock.module('@/components/kortix/settings-list', () => ({ SettingsHeader: host('header') }));
mock.module('@/components/kortix/toast-provider', () => ({
  useToast: () => ({
    success: (m: string) => toastSuccess.push(m),
    error: (m: string) => toastErrors.push(m),
  }),
}));
mock.module('@/components/ui/button', () => ({ Button: host('button') }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/lib/logger', () => ({ log: { error: none, warn: none, info: none, log: none } }));
mock.module('@/lib/utils/use-theme-palette', () => ({ useThemePalette: () => ({ primary: 'black' }) }));
mock.module('@/hooks/useSignOutAndRoute', () => ({
  useSignOutAndRoute: () => ({
    signingOut: false,
    signOutAndRoute: async () => {
      signOutCalls += 1;
      return signOutResult;
    },
  }),
}));
mock.module('@/contexts', () => ({
  useLanguage: () => ({ t: (_key: string, fallback: string) => fallback }),
  useAuthContext: () => ({
    updatePassword: (password: string) => {
      updated.push(password);
      return updateAnswer();
    },
  }),
}));

let ResetPasswordScreen: typeof import('../../app/auth/reset-password').default;
let tree: ReactTestRenderer | undefined;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ default: ResetPasswordScreen } = await import('../../app/auth/reset-password'));
});

afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  replaced.length = 0;
  updated.length = 0;
  toastSuccess.length = 0;
  toastErrors.length = 0;
  updateAnswer = async () => ({ success: true });
  signOutCalls = 0;
  signOutResult = true;
});

const render = () => act(() => void (tree = create(<ResetPasswordScreen />)));
const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');
const field = (label: string) =>
  tree!.root.findAll((n) => n.type === 'input' && n.props.accessibilityLabel === label)[0];
const submitButton = () => tree!.root.findAll((n) => n.type === 'button')[0];
const header = () => tree!.root.findByType('header' as never);
const alertText = () => {
  const node = tree!.root.findAll((n) => n.type === 'text' && n.props.accessibilityRole === 'alert')[0];
  return node ? textOf(node) : null;
};

describe('ResetPasswordScreen', () => {
  test('validates mismatched passwords before calling updatePassword', async () => {
    render();
    act(() => {
      field('New password').props.onChangeText('synthetic-pass-1');
      field('Confirm your password').props.onChangeText('synthetic-pass-2');
    });
    await act(async () => submitButton().props.onPress());
    expect(updated).toEqual([]);
    expect(alertText()).toBe("Passwords don't match");
  });

  test('submits matching password, prevents double-tap, and navigates to / on success', async () => {
    let finish: (value: unknown) => void = none;
    updateAnswer = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    render();
    act(() => {
      field('New password').props.onChangeText('synthetic-pass-1');
      field('Confirm your password').props.onChangeText('synthetic-pass-1');
    });
    await act(async () => {
      submitButton().props.onPress();
      submitButton().props.onPress();
    });
    expect(updated).toEqual(['synthetic-pass-1']);
    await act(async () => {
      finish({ success: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(toastSuccess).toEqual(['Password updated']);
    expect(replaced).toEqual(['/']);
  });

  test('surfaces updatePassword errors cleanly', async () => {
    updateAnswer = async () => ({ success: false, error: { message: 'Password reuse blocked' } });
    render();
    act(() => {
      field('New password').props.onChangeText('synthetic-pass-1');
      field('Confirm your password').props.onChangeText('synthetic-pass-1');
    });
    await act(async () => submitButton().props.onPress());
    expect(alertText()).toBe('Password reuse blocked');
    expect(replaced).toEqual([]);
  });

  test('leaving via header back signs out the recovery session and toasts if sign-out fails', async () => {
    signOutResult = false;
    render();
    await act(async () => header().props.onBack());
    expect(signOutCalls).toBe(1);
    expect(toastErrors).toEqual(['Unable to sign out. Check your connection and try again.']);
  });
});

describe('reset-password locale keys', () => {
  const keys = [
    'newPassword',
    'newPasswordPlaceholder',
    'updatePassword',
    'updatingPassword',
    'passwordUpdated',
    'passwordUpdateFailed',
  ] as const;

  for (const locale of SUPPORTED_LOCALES) {
    test(`${locale} includes all password recovery keys`, () => {
      const auth = require(`../../locales/${locale}.json`).auth as Record<string, unknown>;
      for (const key of keys) {
        expect(typeof auth[key]).toBe('string');
        expect((auth[key] as string).length).toBeGreaterThan(0);
      }
    });
  }
});
