import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- react-test-renderer types lag React 19
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { mockGraph } from '@/lib/testing/mock-graph';

const host =
  (name: string) =>
  ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement(name, props, children);

const replaceMock = mock((_href: string) => {});
const logErrorMock = mock((..._args: unknown[]) => {});
const SafeAreaInsetsContext = React.createContext<{ top: number; bottom: number } | null>(null);

await mockGraph(['@/components/kortix/ErrorBoundary'], [], {
  'react-native': {
    ScrollView: host('scroll'),
    View: host('view'),
  },
  'expo-router': {
    router: { replace: replaceMock },
  },
  nativewind: {
    useColorScheme: () => ({ colorScheme: 'light' }),
  },
  'react-native-safe-area-context': {
    SafeAreaInsetsContext,
  },
  'components/kortix/KortixLogo': {
    KortixLogo: host('logo'),
  },
  'components/ui/button': {
    Button: host('button'),
  },
  'components/ui/text': {
    Text: host('text'),
  },
  'lib/logger': {
    log: { error: logErrorMock, warn: () => {} },
  },
});

const { ErrorBoundary } = await import('./ErrorBoundary');

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

let tree: ReactTestRenderer | undefined;

beforeEach(() => {
  replaceMock.mockReset();
  logErrorMock.mockReset();
});

afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
});

function collectText(node: ReactTestInstance): string[] {
  return node.findAllByType('text' as never).map((el: ReactTestInstance) => {
    const { children } = el.props;
    return Array.isArray(children) ? children.join('') : String(children ?? '');
  });
}

function findButtonByLabel(root: ReactTestInstance, label: string): ReactTestInstance {
  const match = root
    .findAllByType('button' as never)
    .find((btn: ReactTestInstance) => collectText(btn).includes(label));
  if (!match) throw new Error(`Button "${label}" not found`);
  return match;
}

test('renders safe non-PII fallback copy and never exposes raw error message or stack', () => {
  const error = new TypeError('Bearer synthetic-token-123 for synthetic@example.test');
  error.stack = 'TypeError: Bearer synthetic-token-123\n    at internalSecretHandler (/src/auth.ts:42:7)';
  const retry = mock(async () => {});

  act(() => {
    tree = create(<ErrorBoundary error={error} retry={retry} />);
  });

  const root = tree!.root;
  const renderedText = collectText(root);
  expect(renderedText).toContain('Something went wrong');
  expect(renderedText).toContain('An unexpected error occurred. Try again or return home.');

  const serialized = JSON.stringify(tree!.toJSON());
  expect(serialized).not.toContain('synthetic-token-123');
  expect(serialized).not.toContain('synthetic@example.test');
  expect(serialized).not.toContain('internalSecretHandler');

  // Works above SafeAreaProvider using default 24pt insets (+ 24pt padding).
  const scroll = root.findByType('scroll' as never);
  expect(scroll.props.contentContainerStyle.paddingTop).toBe(48);
  expect(scroll.props.contentContainerStyle.paddingBottom).toBe(48);

  // Logs only the error name, never the message or stack.
  expect(logErrorMock).toHaveBeenCalledTimes(1);
  expect(logErrorMock.mock.calls[0]).toEqual(['❌ [ErrorBoundary] Unhandled render error:', 'TypeError']);
});

test('"Try again" calls retry() without navigating', () => {
  const retry = mock(async () => {});

  act(() => {
    tree = create(<ErrorBoundary error={new Error('boom')} retry={retry} />);
  });

  const tryAgain = findButtonByLabel(tree!.root, 'Try again');
  act(() => {
    tryAgain.props.onPress();
  });

  expect(retry).toHaveBeenCalledTimes(1);
  expect(replaceMock).not.toHaveBeenCalled();
});

test('"Go home" navigates to "/" and calls retry()', () => {
  const calls: string[] = [];
  replaceMock.mockImplementation((href: string) => {
    calls.push(`replace:${href}`);
  });
  const retry = mock(async () => {
    calls.push('retry');
  });

  act(() => {
    tree = create(<ErrorBoundary error={new Error('boom')} retry={retry} />);
  });

  const goHome = findButtonByLabel(tree!.root, 'Go home');
  act(() => {
    goHome.props.onPress();
  });

  expect(replaceMock).toHaveBeenCalledTimes(1);
  expect(replaceMock).toHaveBeenCalledWith('/');
  expect(retry).toHaveBeenCalledTimes(1);
  expect(calls).toEqual(['replace:/', 'retry']);
});

test('"Go home" still calls retry() if router.replace throws', () => {
  replaceMock.mockImplementation(() => {
    throw new Error('navigation not ready');
  });
  const retry = mock(async () => {});

  act(() => {
    tree = create(<ErrorBoundary error={new Error('boom')} retry={retry} />);
  });

  const goHome = findButtonByLabel(tree!.root, 'Go home');
  // The crash screen must not crash in turn.
  act(() => {
    goHome.props.onPress();
  });

  expect(replaceMock).toHaveBeenCalledWith('/');
  expect(retry).toHaveBeenCalledTimes(1);
});
