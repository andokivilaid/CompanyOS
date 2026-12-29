import { afterEach, beforeAll, beforeEach, expect, jest, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { useToolPreviewStore } from '@/stores/tool-preview-store';

const Pass = ({ children }: { children?: React.ReactNode }) => children;
const present = mock(() => {});
const PreviewModal = ({ children, ref }: { children?: React.ReactNode; ref: React.Ref<{ present: () => void }> }) => {
  React.useImperativeHandle(ref, () => ({ present }));
  return children;
};
const WebView = (_props: {
  source: { uri: string; headers?: Record<string, string> };
  sharedCookiesEnabled?: boolean;
  onNavigationStateChange?: (nav: { url: string }) => void;
}) => null;
const Image = (_props: {
  source: { uri: string; headers: Record<string, string> } | null;
  onLoad: () => void;
  onError: () => void;
}) => null;
const Button = (_props: { children?: React.ReactNode; onPress: () => void }) => null;
let resolveToken: () => Promise<string | null> = async () => 'first';
// The SDK's `authenticatedRequest` rejects without a token.
const authenticatedRequest = mock(async (url: string) => {
  const token = await resolveToken();
  if (!token) throw new Error('Synthetic missing token');
  return { url, headers: { authorization: `Bearer ${token}` } };
});
mock.module('react-native', () => ({ View: Pass, Platform: { OS: 'ios' }, BackHandler: {} }));
mock.module('react-native-webview', () => ({ WebView }));
mock.module('expo-image', () => ({ Image }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0 }) }));
mock.module('@/api/config', () => ({ API_URL: 'https://api.example.test/v1' }));
mock.module('@kortix/sdk', () => ({ authenticatedRequest }));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: () => null }));
mock.module('@/components/kortix/sheet', () => ({ KortixBottomSheetModal: PreviewModal }));
mock.module('@/components/ui/button', () => ({ Button }));
mock.module('@/components/ui/text', () => ({ Text: Pass }));
mock.module('@/lib/utils/theme', () => ({ THEME: { light: { background: 'white' }, dark: { background: 'black' } } }));
mock.module('@/lib/utils/tone', () => ({ useTone: () => 'light' as const }));

let SandboxPreviewSheet: typeof import('./SandboxPreviewSheet').SandboxPreviewSheet;
let tree: ReactTestRenderer | undefined;
beforeAll(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  SandboxPreviewSheet = (await import('./SandboxPreviewSheet')).SandboxPreviewSheet;
});
beforeEach(() => {
  useToolPreviewStore.getState().closePreview();
  authenticatedRequest.mockClear();
  present.mockClear();
  resolveToken = async () => 'first';
});
afterEach(async () => {
  await act(async () => tree?.unmount());
  tree = undefined;
});
async function mount() {
  await act(async () => { tree = create(<SandboxPreviewSheet />); });
}
async function open(url = 'https://api.example.test/v1/p/synthetic/3000') {
  await act(async () => { useToolPreviewStore.getState().openPreview(url); });
}
function views() {
  if (!tree) throw new Error('Not mounted');
  return tree.root.findAllByType(WebView);
}
function retry() {
  if (!tree) throw new Error('Not mounted');
  return tree.root.findByType(Button).props.onPress();
}

test('resolves the current token on every opening, including the same URL', async () => {
  await mount();
  expect(authenticatedRequest).toHaveBeenCalledTimes(0);
  await open();
  expect(views()[0].props.source.headers).toEqual({ authorization: 'Bearer first' });
  expect(views()[0].props.sharedCookiesEnabled).toBe(true);
  await act(async () => { useToolPreviewStore.getState().closePreview(); });
  resolveToken = async () => 'second';
  await open();
  expect(authenticatedRequest).toHaveBeenCalledTimes(2);
  expect(views()[0].props.source.headers).toEqual({ authorization: 'Bearer second' });
});

test('a renewed link updates the open viewer without presenting it again', async () => {
  await mount();
  await open('https://live.example.test/1');
  expect(present).toHaveBeenCalledTimes(1);
  await open('https://live.example.test/2');
  expect(views()[0].props.source.uri).toBe('https://live.example.test/2');
  expect(present).toHaveBeenCalledTimes(1);
  await act(async () => { useToolPreviewStore.getState().closePreview(); });
  await open('https://live.example.test/2');
  expect(present).toHaveBeenCalledTimes(2);
});

test('public previews render without resolving or sending credentials', async () => {
  await mount();
  await open('https://public.example.test/app');
  expect(views()).toHaveLength(1);
  expect(views()[0].props.source.headers).toBeUndefined();
  expect(views()[0].props.sharedCookiesEnabled).toBe(false);
  expect(authenticatedRequest).toHaveBeenCalledTimes(0);
});

for (const url of [
  'https://api.example.test/v1/artifacts/s/synthetic-token/',
  'https://api.example.test/v1/projects/synthetic-project',
  'https://api.example.test/v1/p/config',
]) {
  test(`an API-host path outside the preview proxy gets no credentials or shared cookies: ${url}`, async () => {
    await mount();
    await open(url);
    expect(views()).toHaveLength(1);
    expect(views()[0].props.source).toEqual({ uri: url, headers: undefined });
    expect(views()[0].props.sharedCookiesEnabled).toBe(false);
    expect(authenticatedRequest).toHaveBeenCalledTimes(0);
  });
}

test('a preview that navigates to an artifact URL on the API host drops credentials and shared cookies', async () => {
  await mount();
  await open();
  expect(views()[0].props.source.headers).toEqual({ authorization: 'Bearer first' });
  expect(views()[0].props.sharedCookiesEnabled).toBe(true);
  expect(views()[0].props.onNavigationStateChange).toBeFunction();
  await act(async () => {
    views()[0].props.onNavigationStateChange?.({ url: 'https://api.example.test/v1/artifacts/s/synthetic-token/' });
  });
  expect(views()[0].props.source).toEqual({
    uri: 'https://api.example.test/v1/artifacts/s/synthetic-token/',
    headers: undefined,
  });
  expect(views()[0].props.sharedCookiesEnabled).toBe(false);
});

for (const failure of ['missing', 'rejected']) {
  test(`${failure} credentials can be retried`, async () => {
    resolveToken = async () => {
      if (failure === 'rejected') throw new Error('Synthetic auth failure');
      return null;
    };
    await mount();
    await open();
    expect(views()).toHaveLength(0);
    resolveToken = async () => 'retried';
    await act(async () => { retry(); });
    expect(views()[0].props.source.headers).toEqual({ authorization: 'Bearer retried' });
  });
}

test('a superseded response never populates the current preview', async () => {
  let finish: (token: string) => void = () => { throw new Error('No pending request'); };
  resolveToken = () => new Promise((resolve) => { finish = resolve; });
  await mount();
  await open();
  expect(views()).toHaveLength(0);
  resolveToken = async () => 'current';
  await open('https://api.example.test/v1/p/synthetic/4000');
  await act(async () => { finish('obsolete'); });
  expect(views()[0].props.source.headers).toEqual({ authorization: 'Bearer current' });
});

test('changing a trusted URL unmounts its old credential before the next request resolves', async () => {
  await mount();
  await open();
  resolveToken = () => new Promise(() => {});
  await open('https://api.example.test/v1/p/synthetic/4000');
  expect(views()).toHaveLength(0);
});

test('the agent desktop is a picture, read again every 5 s with the current token, and says when it is not running', async () => {
  jest.useFakeTimers();
  try {
    const url = 'https://api.example.test/v1/p/synthetic/6901/screenshot';
    await mount();
    await act(async () => { useToolPreviewStore.getState().openPreview(url, 'Agent desktop', 'screenshot'); });
    const image = () => tree!.root.findByType(Image).props;
    const text = () => JSON.stringify(tree!.toJSON());
    expect(views()).toHaveLength(0);
    expect(image().source?.uri).toStartWith(`${url}?t=`);
    expect(image().source?.headers).toEqual({ authorization: 'Bearer first' });

    const first = image().source?.uri;
    resolveToken = async () => 'second';
    await act(async () => { jest.advanceTimersByTime(5_000); });
    expect(image().source?.uri).not.toBe(first);
    expect(image().source?.headers).toEqual({ authorization: 'Bearer second' });

    await act(async () => image().onError());
    expect(text()).toContain('The agent desktop is not running');
    await act(async () => image().onLoad());
    expect(text()).not.toContain('The agent desktop is not running');

    await act(async () => { useToolPreviewStore.getState().closePreview(); });
    const reads = authenticatedRequest.mock.calls.length;
    await act(async () => { jest.advanceTimersByTime(20_000); });
    expect(authenticatedRequest).toHaveBeenCalledTimes(reads);
  } finally {
    jest.useRealTimers();
  }
});
