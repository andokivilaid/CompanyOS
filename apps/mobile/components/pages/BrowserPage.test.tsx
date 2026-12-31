import { afterEach, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import type { PageTab } from '@/stores/tab-store';
import React from 'react';
import { type ReactTestRenderer, act, create } from 'react-test-renderer';

type HostProps = { children?: React.ReactNode; [key: string]: unknown };
const Pass = ({ children }: HostProps) => React.createElement(React.Fragment, null, children);
const host =
  (name: string) =>
  ({ children, ...props }: HostProps) =>
    React.createElement(name, props, children);
const Empty = () => null;

const PREVIEW_URL = 'https://api.example.test/v1/p/sbx_1/3000/';
const ARTIFACT_URL = 'https://api.example.test/v1/artifacts/s/synthetic-token/';

interface WebViewProps {
  source: { uri: string; headers?: Record<string, string> };
  sharedCookiesEnabled?: boolean;
  onNavigationStateChange?: (nav: {
    url: string;
    canGoBack: boolean;
    canGoForward: boolean;
    loading: boolean;
  }) => void;
}
let latestWebView: WebViewProps | undefined;

const WebView = (props: WebViewProps) => {
  latestWebView = props;
  return React.createElement('webview');
};
WebView.displayName = 'WebView';

interface InputProps {
  value?: string;
  onChangeText?: (value: string) => void;
  onSubmitEditing?: () => void;
}
let latestInput: InputProps | undefined;
const Input = (props: InputProps) => {
  latestInput = props;
  return React.createElement('input', { value: props.value });
};

const authenticatedRequest = mock(async (url: string) => ({
  url,
  headers: { authorization: 'Bearer synthetic-token' },
}));

const tabState = {
  tabStateById: {} as Record<string, Record<string, unknown>>,
  setTabState: () => undefined,
};
const useTabStore = Object.assign(
  (selector: (state: typeof tabState) => unknown) => selector(tabState),
  { getState: () => tabState },
);

mock.module('react-native', () => ({ View: host('view') }));
mock.module('react-native-webview', () => ({ WebView }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('expo-linking', () => ({ openURL: () => undefined }));
mock.module('@/lib/haptics', () => ({ haptics: { tap: () => undefined } }));
mock.module('@/lib/icons', () => ({
  ArrowLeftIcon: Empty,
  ArrowRightIcon: Empty,
  ArrowSquareOutIcon: Empty,
  GlobeIcon: Empty,
  ArrowClockwiseIcon: Empty,
  XIcon: Empty,
}));
mock.module('@/components/ui/button', () => ({ Button: Pass }));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: Empty }));
mock.module('@/components/kortix/pinned-bar', () => ({
  PinnedBar: Pass,
  usePinnedBarInset: () => 0,
}));
mock.module('@/components/kortix/liquid-glass', () => ({
  GlassButtons: Pass,
  GlassGroup: Pass,
  useLiquidGlassAvailable: () => false,
}));
mock.module('@/components/kortix/toast-provider', () => ({ useToast: () => ({ error: () => undefined }) }));
mock.module('@/components/ui/text', () => ({ Text: Pass }));
mock.module('@/components/ui/icon', () => ({ Icon: Empty }));
mock.module('@/components/ui/input', () => ({ Input }));
mock.module('@/contexts/SandboxContext', () => ({
  useSandboxContext: () => ({ sandboxId: 'sbx_1', sandboxUrl: undefined }),
}));
mock.module('@/lib/platform/client', () => ({
  getSandboxPortUrl: (sandboxId: string, port: string) =>
    `https://api.example.test/v1/p/${sandboxId}/${port}`,
}));
mock.module('@/stores/tab-store', () => ({ useTabStore }));
mock.module('@kortix/sdk', () => ({ authenticatedRequest }));
mock.module('@/api/config', () => ({ API_URL: 'https://api.example.test/v1' }));
mock.module('@/components/kortix/page-header', () => ({
  PageHeader: ({ title }: { title?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, title),
}));
mock.module('@/components/kortix/page-content', () => ({ PageContent: Pass }));
mock.module('@/lib/utils/theme', () => ({
  THEME: {
    light: { background: 'white', mutedForeground: 'gray' },
    dark: { background: 'black', mutedForeground: 'gray' },
  },
}));

let BrowserPage: typeof import('./BrowserPage').BrowserPage;
let tree: ReactTestRenderer | undefined;

beforeAll(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  BrowserPage = (await import('./BrowserPage')).BrowserPage;
});

beforeEach(() => {
  authenticatedRequest.mockClear();
  latestWebView = undefined;
  latestInput = undefined;
});

afterEach(async () => {
  await act(async () => tree?.unmount());
  tree = undefined;
});

type BrowserPageTab = PageTab & { metadata?: { url?: string; port?: number } };

async function mount(page: BrowserPageTab) {
  await act(async () => {
    tree = create(
      <BrowserPage page={page} onBack={() => undefined} onOpenDrawer={() => undefined} />,
    );
  });
  await act(async () => {});
}

function pageWith(metadata?: BrowserPageTab['metadata']): BrowserPageTab {
  return { id: 'page:browser', label: 'Browser', metadata };
}

test('a sandbox-preview URL receives the session bearer and shared cookies', async () => {
  await mount(pageWith({ url: PREVIEW_URL }));
  expect(latestWebView?.source).toEqual({
    uri: PREVIEW_URL,
    headers: { authorization: 'Bearer synthetic-token' },
  });
  expect(latestWebView?.sharedCookiesEnabled).toBe(true);
});

test('an artifact URL on the API host receives no bearer and no shared cookies', async () => {
  await mount(pageWith({ url: ARTIFACT_URL }));
  expect(latestWebView?.source).toEqual({ uri: ARTIFACT_URL, headers: undefined });
  expect(latestWebView?.sharedCookiesEnabled).toBe(false);
});

test('a navigation from a preview to an artifact URL drops credentials and shared cookies', async () => {
  await mount(pageWith({ url: PREVIEW_URL }));
  expect(latestWebView?.source.headers).toEqual({ authorization: 'Bearer synthetic-token' });
  await act(async () => {
    latestWebView?.onNavigationStateChange?.({
      url: ARTIFACT_URL,
      canGoBack: true,
      canGoForward: false,
      loading: false,
    });
  });
  expect(latestWebView?.source).toEqual({ uri: ARTIFACT_URL, headers: undefined });
  expect(latestWebView?.sharedCookiesEnabled).toBe(false);
});

test('a typed artifact URL on the API host loads without bearer or shared cookies', async () => {
  await mount(pageWith());
  await act(async () => {
    latestInput?.onChangeText?.(ARTIFACT_URL);
  });
  await act(async () => {
    latestInput?.onSubmitEditing?.();
  });
  expect(latestWebView?.source).toEqual({ uri: ARTIFACT_URL, headers: undefined });
  expect(latestWebView?.sharedCookiesEnabled).toBe(false);
});
