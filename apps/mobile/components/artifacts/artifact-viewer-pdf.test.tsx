/**
 * A PDF artifact in the Android viewer (KRTX-6256): Android's WebView draws no
 * PDF, so the viewer reads the file from its signed URL and draws it with the
 * file preview's pdf.js page. Every failure ends in a readable state. Only the
 * native surfaces and `fetch` are stand-ins: `PdfPreview` and its page are real.
 */
import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { ApiError } from '@kortix/sdk';
import { useArtifactViewerStore as store } from '@/stores/artifact-viewer-store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
type Props = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) =>
  function Host({ children, ...props }: Props) {
    return React.createElement(name, props, children);
  };
const none = () => null;
const FIRST = 'https://api.example.test/v1/artifacts/s/first/';
const FRESH = 'https://api.example.test/v1/artifacts/s/fresh/';

let entry = 'report.pdf';
let url = FIRST;
/** What the next authorized read answers: a signed URL, or an error. */
let nextRead: string | ApiError = FIRST;
let readError: ApiError | null = null;
const refetch = async () => {
  if (nextRead instanceof ApiError) readError = nextRead;
  else url = nextRead;
  return { isError: !!readError, data: detail() };
};
const detail = () => ({
  artifact_id: 'artifact-a',
  title: 'Synthetic report',
  type: 'file',
  entry,
  version: { view_url: url },
});
const opened: string[] = [];
const platform = { OS: 'android' };

// The viewer's reveal, gestures and chrome: they settle at once.
const Pass = ({ children }: Props) => React.createElement(React.Fragment, {}, children);
const panChain = () => {
  const chain: Record<string, (...args: unknown[]) => unknown> = {};
  for (const method of ['activeOffsetY', 'failOffsetX', 'onUpdate', 'onEnd', 'onFinalize']) {
    chain[method] = () => chain;
  }
  return chain;
};

mock.module('@rn-primitives/portal', () => ({
  Portal: (props: Props) => React.createElement('portal', props, props.children),
}));
mock.module('expo-image', () => ({ Image: host('image') }));
mock.module('expo-linear-gradient', () => ({ LinearGradient: host('gradient') }));
mock.module('react-native-gesture-handler', () => ({
  Gesture: { Pan: panChain },
  GestureDetector: Pass,
  GestureHandlerRootView: host('gesture-root'),
}));
mock.module('react-native-reanimated', () => ({
  default: { View: host('animated-view') },
  Easing: {
    bezier: () => (v: number) => v,
    out: () => (v: number) => v,
    quad: (v: number) => v,
  },
  useSharedValue: <T,>(initial: T) => ({ value: initial }),
  useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
  useReducedMotion: () => false,
  withSpring: <T,>(toValue: T, _config?: unknown, cb?: (finished: boolean) => void) => {
    cb?.(true);
    return toValue;
  },
  withTiming: <T,>(toValue: T, _config?: unknown, cb?: (finished: boolean) => void) => {
    cb?.(true);
    return toValue;
  },
}));
mock.module('react-native-worklets', () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
}));
mock.module('react-native', () => ({
  View: host('view'),
  Pressable: host('pressable'),
  StyleSheet: { absoluteFill: {}, create: <T,>(styles: T) => styles },
  Share: { share: async () => {} },
  ScrollView: host('scroll'),
  Platform: platform,
  BackHandler: { addEventListener: () => ({ remove: none }) },
  useWindowDimensions: () => ({ width: 400, height: 800 }),
}));
mock.module('react-native-webview', () => ({ WebView: host('webview') }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('expo-file-system/legacy', () => ({}));
mock.module('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 24 }),
}));
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module('@/contexts/AuthContext', () => ({
  useAuthContext: () => ({ user: { id: 'user-a' } }),
}));
mock.module('@kortix/sdk/react', () => ({
  useArtifact: () => ({ data: detail(), isError: !!readError, error: readError, refetch }),
  useArtifactFolders: () => ({ data: [] }),
  useArtifactMutations: () => ({ pin: { mutate: none }, remove: { mutate: none } }),
}));
mock.module('@/components/artifacts/ArtifactActionsSheet', () => ({ ArtifactActionsSheet: none }));
mock.module('@/components/artifacts/ArtifactWebView', () => ({ ArtifactWebView: host('page') }));
mock.module('@/components/kortix/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: none, dialog: null }),
}));
mock.module('@/lib/utils/fonts', () => ({
  FONT_FAMILY: { regular: 'Roobert-Regular', medium: 'Roobert-Medium', semibold: 'Roobert-SemiBold' },
}));
mock.module('@/components/kortix/header-button', () => ({
  HEADER_BUTTON_PT: 44,
  HEADER_BUTTON_SIZE: 'icon-lg',
  HEADER_ICON_SIZE: 20,
}));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: host('loader') }));
mock.module('@/components/kortix/liquid-glass', () => ({
  GlassButtons: Pass,
  useLiquidGlassAvailable: () => false,
}));
mock.module('@/components/kortix/native-menu-button', () => ({
  NATIVE_MENU_AVAILABLE: false,
  NativeMenuButton: none,
}));
mock.module('@/components/kortix/toast-provider', () => ({
  useToast: () => ({ error: none, success: none }),
}));
mock.module('@/components/markdown/markdown-text', () => ({ MarkdownText: host('text') }));
mock.module('@/components/ui/button', () => ({ Button: host('button') }));
mock.module('@/components/ui/icon', () => ({ Icon: none }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/lib/icons', () => ({
  CaretLeftIcon: none,
  DotsThreeIcon: none,
  ShareNetworkIcon: none,
  XIcon: none,
  MusicNotesIcon: none,
  PlayIcon: none,
  WarningCircleIcon: none,
}));
mock.module('@/lib/haptics', () => ({ haptics: { tap: none } }));
mock.module('@/lib/logger', () => ({ log: { error: none, warn: none } }));
mock.module('@/lib/utils/open-link', () => ({
  openLink: async (link: string) => void opened.push(link),
}));
mock.module('@/lib/utils/resolve-local-url', () => ({ resolveLocalUrl: (link: string) => link }));
mock.module('@/lib/utils/tone', () => ({ useTone: () => 'light' }));
mock.module('@/lib/utils/theme', () => ({
  THEME: {
    light: { background: 'white', foreground: 'black', mutedForeground: 'gray' },
    dark: { background: 'black', foreground: 'white', mutedForeground: 'gray', primaryForeground: 'black' },
  },
  withAlpha: (color: string) => color,
}));
mock.module('@/lib/files/hooks', () => ({
  blobToDataURL: async (blob: Blob) =>
    `data:application/pdf;base64,${Buffer.from(await blob.arrayBuffer()).toString('base64')}`,
}));
const { ArtifactViewerSheet } = await import('./ArtifactViewerSheet');

const PDF = '%PDF-1.4 two synthetic pages';
const pdf = (headers: Record<string, string> = {}) =>
  new Response(PDF, { headers: { 'content-type': 'application/pdf', ...headers } });
const realFetch = globalThis.fetch;
const requests: { url: string; init: RequestInit | undefined }[] = [];
let answer: (link: string, init?: RequestInit) => Response | Promise<Response>;
let tree: ReactTestRenderer | undefined;
const screen = () => <ArtifactViewerSheet projectId="project-a" onNewChat={none} />;

beforeEach(() => {
  answer = () => pdf();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), init });
      return answer(String(input), init);
    },
    { preconnect: none }
  );
});
afterEach(async () => {
  await act(async () => tree?.unmount());
  tree = undefined;
  store.setState({ projectId: null, target: null, userId: null, byUser: {} });
  globalThis.fetch = realFetch;
  jest.useRealTimers();
  platform.OS = 'android';
  entry = 'report.pdf';
  url = nextRead = FIRST;
  readError = null;
  requests.length = opened.length = 0;
});

async function openViewer() {
  store.setState({ userId: 'user-a' });
  store.getState().setProjectId('project-a');
  store.getState().open({ projectId: 'project-a', artifactId: 'artifact-a' });
  await act(async () => {
    tree = create(screen());
  });
  // The query hands a read's result to the viewer as a new render.
  await act(async () => tree?.update(screen()));
}
const all = (name: string): ReactTestInstance[] =>
  tree?.root.findAll((node) => (node.type as unknown) === name) ?? [];
const texts = () => all('text').map((node) => node.props.children);
/** The body's buttons. The top bar's are icons with no text. */
const bodyButtons = () =>
  all('button').filter((button) => button.findAll((n) => (n.type as unknown) === 'text').length > 0);
const buttons = () =>
  bodyButtons().map((button) => button.findAll((n) => (n.type as unknown) === 'text')[0]?.props.children);
const press = (label: string) =>
  act(async () => bodyButtons()[buttons().indexOf(label)]?.props.onPress());
/** What the pdf.js page tells the app. */
const pageSays = (data: string) =>
  act(async () => all('webview')[0]?.props.onMessage({ nativeEvent: { data } }));

test('a PDF draws in the viewer from its signed URL, with no session credential', async () => {
  await openViewer();
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe(`${FIRST}report.pdf?download=1`);
  expect(requests[0]?.init?.credentials).toBe('omit');
  expect(requests[0]?.init?.headers).toBeUndefined();
  const [page] = all('webview');
  expect(page?.props.source.html).toContain(btoa(PDF));
  // The page holds the bytes, never the signed URL.
  expect(page?.props.source.html).not.toContain('/artifacts/s/');
  await pageSays('ready');
  expect(all('webview')).toHaveLength(1);
  expect(buttons()).toEqual([]);
});

test('iOS keeps its own PDF page: the artifact WebView on the signed URL', async () => {
  platform.OS = 'ios';
  await openViewer();
  expect(requests).toHaveLength(0);
  expect(all('webview')).toHaveLength(0);
  expect(all('page').map((page) => page.props.viewUrl)).toEqual([FIRST]);
});

test('a file that is not a PDF keeps Open in browser and Download, and reads nothing', async () => {
  entry = 'deck.pptx';
  await openViewer();
  expect(requests).toHaveLength(0);
  expect(all('webview')).toHaveLength(0);
  expect(texts()).toContain('artifacts.fileNoPreview');
  expect(buttons()).toEqual(['artifacts.openInBrowser', 'artifacts.download']);
});

test('a page whose process Android killed offers Try again and Download', async () => {
  await openViewer();
  await pageSays('ready');
  await act(async () => all('webview')[0]?.props.onRenderProcessGone());
  expect(all('webview')).toHaveLength(0);
  expect(buttons()).toEqual(['artifacts.retry', 'artifacts.download']);
});

test('a PDF the page cannot draw offers Try again and Download', async () => {
  await openViewer();
  await pageSays('error');
  expect(all('webview')).toHaveLength(0);
  expect(texts()).toContain('artifacts.openError');
  expect(buttons()).toEqual(['artifacts.retry', 'artifacts.download']);
  await press('artifacts.download');
  expect(opened).toEqual([`${FIRST}report.pdf?download=1`]);
  await press('artifacts.retry');
  expect(requests).toHaveLength(2);
  expect(all('webview')).toHaveLength(1);
});

for (const [name, failure] of [
  ['no network', () => Promise.reject(new TypeError('Network request failed'))],
  ['a server error', () => new Response('{}', { status: 503 })],
] as const) {
  test(`${name} offers Try again and Download`, async () => {
    answer = failure;
    await openViewer();
    expect(all('webview')).toHaveLength(0);
    expect(buttons()).toEqual(['artifacts.retry', 'artifacts.download']);
  });
}

test('an expired link is read again once and the PDF draws from the fresh one', async () => {
  answer = (link) => (link.startsWith(FRESH) ? pdf() : new Response('{}', { status: 404 }));
  nextRead = FRESH;
  await openViewer();
  expect(requests.map((request) => request.url)).toEqual([
    `${FIRST}report.pdf?download=1`,
    `${FRESH}report.pdf?download=1`,
  ]);
  expect(all('webview')).toHaveLength(1);
});

test('a link refused after the fresh read shows no content and no Download', async () => {
  answer = () => new Response('{}', { status: 403 });
  nextRead = FRESH;
  await openViewer();
  expect(requests).toHaveLength(2);
  expect(all('webview')).toHaveLength(0);
  expect(buttons()).toEqual(['artifacts.retry']);
});

test('an artifact the reader may no longer open shows as not available', async () => {
  answer = () => new Response('{}', { status: 404 });
  nextRead = new ApiError('Forbidden', { status: 403 });
  await openViewer();
  expect(all('webview')).toHaveLength(0);
  expect(texts()).toContain('artifacts.notFoundTitle');
  expect(buttons()).toEqual([]);
});

const LIMIT = 10 * 1024 * 1024;
for (const [name, large] of [
  ['by its header', () => pdf({ 'content-length': String(LIMIT + 1) })],
  ['by its bytes', () => new Response(new Uint8Array(LIMIT + 1))],
] as const) {
  test(`a PDF too large for the page, ${name}, keeps Download`, async () => {
    answer = large;
    await openViewer();
    expect(requests[0]?.init?.signal?.aborted).toBe(true);
    expect(all('webview')).toHaveLength(0);
    expect(texts()).toContain('artifacts.fileNoPreview');
    expect(buttons()).toEqual(['artifacts.openInBrowser', 'artifacts.download']);
  });
}

test('a PDF at the limit still draws', async () => {
  answer = () => pdf({ 'content-length': String(LIMIT) });
  await openViewer();
  expect(all('webview')).toHaveLength(1);
});

test('a page that never draws ends in Try again and Download; a drawn one stays', async () => {
  jest.useFakeTimers();
  await openViewer();
  await act(async () => void jest.advanceTimersByTime(60_000));
  expect(buttons()).toEqual(['artifacts.retry', 'artifacts.download']);

  await press('artifacts.retry');
  await pageSays('ready');
  await act(async () => void jest.advanceTimersByTime(60_000));
  expect(all('webview')).toHaveLength(1);
  expect(buttons()).toEqual([]);
});

test('closing the viewer cancels the read', async () => {
  answer = () => new Promise<Response>(none);
  await openViewer();
  await act(async () => store.getState().close());
  expect(requests[0]?.init?.signal?.aborted).toBe(true);
});
