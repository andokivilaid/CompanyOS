/**
 * Library cards (KRTX-5421, KRTX-6255): the real `ArtifactsPage` with its real
 * cards, thumbnails, slots and content rules, in English. The WebView, the list
 * and the UI primitives are host stubs; the list reports which cards are on
 * screen the way `FlatList` does (`onViewableItemsChanged`).
 */
import { afterEach, beforeAll, beforeEach, expect, jest, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import i18next from 'i18next';

import * as sdk from '@kortix/sdk';

import en from '@/locales/en.json';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface Props {
  children?: React.ReactNode;
  [key: string]: unknown;
}
const host =
  (name: string) =>
  ({ children, ...props }: Props) =>
    React.createElement(name, props, children);
const Pass = ({ children }: Props) => <>{children}</>;
const Empty = () => null;
const noop = () => {};

const i18n = i18next.createInstance();
void i18n.init({
  lng: 'en',
  resources: { en: { translation: en } },
  interpolation: { escapeValue: false },
});

const view = (id: string, name: string) => ({
  artifact_id: id,
  title: name,
  type: name.endsWith('.md') ? 'doc' : name.endsWith('.pdf') ? 'file' : 'html',
  entry: name,
  updated_at: '2026-12-01T00:00:00Z',
  view_url: `https://api.example.test/v1/artifacts/s/token-${id}/`,
});
let artifacts: Array<ReturnType<typeof view> & Record<string, unknown>> = [];
/** What the artifact read answers beside its rows. */
let read = { isPending: false, isError: false };
/** The ids the page opened in the viewer, and the ids it opened the actions sheet for. */
let opened: string[] = [];
let acted: string[] = [];
let appSessions: string[][] = [];
let browserUrls: string[] = [];
let apps: Array<Record<string, unknown>> = [];
let viewable: ((info: { viewableItems: Array<{ key: string }> }) => void) | undefined;
let listRefresh: (() => Promise<unknown>) | undefined;
let listState: { isLoading?: boolean; errorMessage?: string | null; emptyLabel?: string | null } = {};
let folders: Array<{ folder_id: string; name: string }> = [];

const platform = { OS: 'ios' };
mock.module('react-native', () => ({
  View: host('view'),
  Platform: platform,
  BackHandler: { addEventListener: () => ({ remove: noop }) },
  StyleSheet: { absoluteFill: { position: 'absolute' } },
}));
mock.module('react-native-webview', () => ({
  WebView: (props: Props) => React.createElement('webview', { ...props, testID: 'frame' }),
}));
/** What the next Skia capture reads back: 4 channels a pixel. */
let capturedPixels = new Uint8Array([255, 255, 255, 255, 0, 0, 0, 255]);
mock.module('@shopify/react-native-skia', () => ({
  makeImageFromView: async () => ({
    readPixels: () => capturedPixels,
    encodeToBase64: () => 'UE5H',
    dispose: noop,
  }),
}));
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: i18n.t }) }));
mock.module('expo-router', () => ({ useIsFocused: () => true }));
mock.module('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: apps,
    isPending: false,
    isFetching: false,
    isError: false,
    refetch: async () => {},
  }),
}));
const realSdk = { ...sdk };
mock.module('@kortix/sdk', () => ({
  ...realSdk,
  createAppAccessSession: async (projectId: string, appId: string) => {
    appSessions.push([projectId, appId]);
    return { url: 'https://app.example.test/session' };
  },
}));
mock.module('@kortix/sdk/react', () => ({
  useFeatureFlag: () => ({ enabled: true, isLoading: false }),
  useArtifactFolders: () => ({ data: [], isSuccess: true }),
  useArtifacts: () => ({
    data: read.isPending || read.isError ? undefined : artifacts,
    ...read,
    isFetching: read.isPending,
    refetch: async () => {},
  }),
  useAppAccess: (_project: string, appId: string, options: { session: boolean }) => ({
    session: options.session
      ? { data: { url: `https://${appId}.apps.example.test/` }, isError: false }
      : {},
  }),
}));
mock.module('@/components/artifacts/ArtifactActionsSheet', () => ({
  ArtifactActionsSheet: React.forwardRef(function TestActionsSheet(_props: Props, ref) {
    React.useImperativeHandle(ref, () => ({
      present: (artifact: { artifact_id: string }) => acted.push(artifact.artifact_id),
    }));
    return null;
  }),
}));
mock.module('@/components/artifacts/artifact-folders', () => ({
  ArtifactFolderGlyph: Empty,
  folderChildren: () => folders,
}));
mock.module('@/components/kortix/page-content', () => ({ PageContent: Pass }));
mock.module('@/components/kortix/page-header', () => ({ PageHeader: Empty }));
mock.module('@/components/kortix/page-list', () => ({
  PageList: <T,>({
    data,
    renderItem,
    keyExtractor,
    onViewableItemsChanged,
    onRefresh,
    ...state
  }: typeof listState & {
    data: readonly T[];
    renderItem: (item: T, index: number) => React.ReactNode;
    keyExtractor: (item: T) => string;
    onViewableItemsChanged: NonNullable<typeof viewable>;
    onRefresh: NonNullable<typeof listRefresh>;
  }) => {
    viewable = onViewableItemsChanged;
    listRefresh = onRefresh;
    listState = state;
    return (
      <>
        {data.map((item, index) => (
          <React.Fragment key={keyExtractor(item)}>{renderItem(item, index)}</React.Fragment>
        ))}
      </>
    );
  },
}));
mock.module('@/components/kortix/search-list-header', () => ({ SearchListHeader: Empty }));
mock.module('@/components/kortix/bottom-search-bar', () => ({
  BottomSearchBar: Empty,
  useBottomSearchInset: () => 0,
  usesBottomSearch: () => true,
}));
mock.module('@/components/kortix/liquid-glass', () => ({
  GlassButtons: Pass,
  LIQUID_GLASS_AVAILABLE: false,
}));
mock.module('@/components/kortix/pinned-bar', () => ({
  PinnedBar: Pass,
  usePinnedBarInset: () => 0,
}));
mock.module('@/components/kortix/header-button', () => ({
  HEADER_BUTTON_SIZE: 'icon',
  HEADER_ICON_SIZE: 20,
}));
mock.module('@/components/kortix/native-select', () => ({ NativeSelect: Empty }));
mock.module('@/components/kortix/settings-list', () => ({
  SettingsGroup: Pass,
  SettingsRow: Empty,
}));
mock.module('@/components/kortix/toast-provider', () => ({ useToast: () => ({ error: noop }) }));
mock.module('@/components/ui/button', () => ({ Button: host('button') }));
mock.module('@/components/ui/icon', () => ({
  Icon: ({ as }: { as: { glyph: string } }) => React.createElement('glyph', { glyph: as.glyph }),
}));
const Text = host('text');
mock.module('@/components/ui/text', () => ({ Text }));
const icon = (name: string) => Object.assign(() => null, { glyph: name });
mock.module('@/lib/icons', () => ({
  AppWindowIcon: icon('app'),
  ArrowUpRightIcon: icon('arrow'),
  BooksIcon: icon('books'),
  BrowserIcon: icon('page'),
  CaretDownIcon: icon('caret'),
  DotsThreeIcon: icon('dots'),
  FilePdfIcon: icon('pdf'),
  FileTextIcon: icon('doc'),
  GlobeIcon: icon('globe'),
  HashIcon: icon('canvas'),
  PresentationChartIcon: icon('slides'),
  PushPinIcon: icon('pin'),
  TableIcon: icon('sheet'),
  XIcon: icon('x'),
}));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: host('spinner') }));
mock.module('@/lib/haptics', () => ({ haptics: { tap: noop, selection: noop } }));
mock.module('@/lib/projects/hooks', () => ({
  projectKeys: { apps: (id: string) => ['apps', id] },
}));
mock.module('@/lib/ui/format', () => ({ formatRelativeTime: () => '1h' }));
mock.module('@/lib/utils/open-link', () => ({
  openLink: async (url: string) => { browserUrls.push(url); },
}));
mock.module('@/lib/ui/use-debounced-value', () => ({
  useDebouncedValue: (value: string) => value,
}));
mock.module('@/lib/utils/theme', () => ({ THEME: { light: { background: 'white' } } }));
mock.module('@/lib/utils/tone', () => ({ useTone: () => 'light' }));
mock.module('@/lib/utils/resolve-local-url', () => ({ resolveLocalUrl: (url: string) => url }));
mock.module('@/stores/artifact-chat-store', () => ({
  useArtifactChatStore: { getState: () => ({ attach: noop }) },
}));
mock.module('@/stores/artifact-viewer-store', () => ({
  useArtifactViewerStore: {
    getState: () => ({ open: (target: { artifactId: string }) => opened.push(target.artifactId) }),
  },
}));

let ArtifactsPage: typeof import('./ArtifactsPage').ArtifactsPage;
let tree: ReactTestRenderer;

beforeAll(async () => {
  ({ ArtifactsPage } = await import('./ArtifactsPage'));
});
beforeEach(() => {
  platform.OS = 'ios';
  folders = [];
  read = { isPending: false, isError: false };
  opened = [];
  acted = [];
  appSessions = [];
  browserUrls = [];
  artifacts = [
    view('doc-1', 'index.md'),
    view('page-1', 'index.html'),
    view('pdf-1', 'report.pdf'),
    view('doc-2', 'notes.md'),
    view('doc-3', 'plan.md'),
  ];
  apps = [
    {
      app_id: 'app-1',
      name: 'Synthetic app',
      updated_at: '2026-11-01T00:00:00Z',
      viewer_can_access: true,
      active_deployment_id: 'dep-1',
      desired_state: 'running',
      hosting_type: 'static',
      capabilities: ['preview'],
      url: 'https://app-1.apps.example.test/',
      external_url: null,
    },
  ];
});
afterEach(async () => {
  await act(async () => tree.unmount());
});

async function mount() {
  await act(async () => {
    tree = create(<ArtifactsPage projectId="project-1" onNewChat={noop} />);
  });
}
async function onScreen(...keys: string[]) {
  await act(async () => viewable?.({ viewableItems: keys.map((key) => ({ key })) }));
}
/** The card of an item, found by the name a screen reader starts with. */
const row = (title: string) => {
  const found = tree.root.findAll((node) => node.props.testID === 'library-card', { deep: false });
  const card = found.find((node) => button(node).props.accessibilityLabel.startsWith(`${title}, `));
  if (!card) throw new Error(`no card for ${title}`);
  return card;
};
/** The card itself, which opens the item. */
const button = (card: ReactTestInstance) =>
  card.find((node) => node.type === 'button' && typeof node.props.accessibilityState?.disabled === 'boolean');
/** The line under the title, as drawn. */
const facts = (title: string) => {
  const lines = row(title).findAll((node) => node.type === Text && node.props.variant === 'muted');
  return lines.map((node) => node.props.children).join();
};
/** Every glyph of a card outside its preview and its actions button. */
const marks = (title: string) =>
  button(row(title))
    .findAll((node) => typeof node.type === 'string' && typeof node.props.glyph === 'string')
    .map((node) => node.props.glyph);
const tile = (label: string) =>
  row(label).find((node) => node.props.testID === 'library-thumbnail');
const frame = (label: string): ReactTestInstance | undefined =>
  row(label).findAll((node) => node.props.testID === 'frame')[0];
/** The frame of a row that must have one. */
function mounted(label: string): ReactTestInstance {
  const found = frame(label);
  if (!found) throw new Error(`no preview frame in the row ${label}`);
  return found;
}
/** The kind glyph inside a tile. */
const glyph = (node: ReactTestInstance) =>
  node.find((child) => typeof child.props.glyph === 'string').props.glyph;
async function post(label: string, data: string) {
  await act(async () => frame(label)?.props.onMessage({ nativeEvent: { data } }));
}

test('every card has a fixed preview holding its kind glyph, and off-screen cards load nothing', async () => {
  artifacts.push({ ...view('canvas-1', 'Planning canvas'), type: 'canvas' });
  await mount();
  const glyphs = ['index.md', 'index.html', 'report.pdf', 'Planning canvas', 'Synthetic app'].map((label) =>
    glyph(tile(label))
  );
  expect(glyphs).toEqual(['doc', 'page', 'pdf', 'canvas', 'app']);
  expect(tile('index.md').props.style).toEqual({ aspectRatio: 16 / 9 });
  expect(tree.root.findAll((node) => node.props.testID === 'frame')).toHaveLength(0);
});

test('an App with an icon shows it in its tile instead of the App glyph, and the glyph again when it fails to load', async () => {
  apps = [{ ...apps[0], icon_url: 'https://api.example.test/v1/apps/icons/token-1' }];
  await mount();
  const image = tile('Synthetic app').find((node) => node.props.testID === 'library-app-icon');
  expect(image.props.source).toEqual({ uri: 'https://api.example.test/v1/apps/icons/token-1' });
  expect(tile('Synthetic app').findAll((node) => typeof node.props.glyph === 'string')).toHaveLength(0);
  await act(async () => image.props.onError());
  expect(glyph(tile('Synthetic app'))).toBe('app');
  expect(tile('Synthetic app').findAll((node) => node.props.testID === 'library-app-icon')).toHaveLength(0);
});

test('rows on screen load at most three previews at once, hidden until their page has drawn', async () => {
  await mount();
  await onScreen('doc-1', 'page-1', 'pdf-1', 'doc-2', 'doc-3', 'app:app-1');
  // A PDF never frames; doc-3 and the App wait for a slot.
  expect(
    ['index.md', 'index.html', 'report.pdf', 'notes.md', 'plan.md', 'Synthetic app'].map(
      (l) => !!frame(l)
    )
  ).toEqual([true, true, false, true, false, false]);
  const doc = mounted('index.md');
  expect(doc.props.source).toEqual({ uri: 'https://api.example.test/v1/artifacts/s/token-doc-1/' });
  expect(doc.props.incognito).toBe(true);
  expect(doc.props.style.opacity).toBe(0);
  // The glyph stays under the frame: the tile never changes size.
  expect(glyph(tile('index.md'))).toBe('doc');

  await post('index.md', 'content');
  expect(mounted('index.md').props.style.opacity).toBe(1);
  // Its slot goes to the next row on screen.
  expect(!!frame('plan.md')).toBe(true);
  expect(!!frame('Synthetic app')).toBe(false);

  await post('index.html', 'content');
  const app = mounted('Synthetic app');
  expect(app.props.source).toEqual({ uri: 'https://app-1.apps.example.test/' });
  expect(app.props.incognito).toBe(false);
});

test('an empty page keeps its glyph until a pull to refresh; a row that leaves the screen drops its frame', async () => {
  await mount();
  await onScreen('doc-1', 'page-1');
  await post('index.html', 'empty');
  expect(frame('index.html')).toBeUndefined();
  expect(glyph(tile('index.html'))).toBe('page');

  await onScreen('page-1');
  expect(frame('index.md')).toBeUndefined();
  expect(frame('index.html')).toBeUndefined();

  await act(async () => {
    await listRefresh?.();
  });
  expect(!!frame('index.html')).toBe(true);
});

test('a frame refuses to leave its artifact page; only exact content messages count', async () => {
  await mount();
  await onScreen('doc-1');
  const guard: (request: { url: string; isTopFrame?: boolean }) => boolean =
    mounted('index.md').props.onShouldStartLoadWithRequest;
  expect(
    guard({ url: 'https://api.example.test/v1/artifacts/s/token-doc-1/', isTopFrame: true })
  ).toBe(true);
  expect(guard({ url: 'https://elsewhere.example.test/', isTopFrame: true })).toBe(false);
  expect(guard({ url: 'tel:123', isTopFrame: true })).toBe(false);
  await post('index.md', 'hello');
  expect(mounted('index.md').props.style.opacity).toBe(0);
});

// react-native-webview's Android `incognito` calls the process-wide
// `CookieManager.removeAllCookies`: one artifact preview mounting would sign
// out every App WebView. The content server's CSP sandbox isolates the page.
test('Android: artifact and App previews load side by side; no frame empties the shared cookie store', async () => {
  platform.OS = 'android';
  await mount();
  await onScreen('app:app-1', 'doc-1', 'page-1');
  const frames = ['Synthetic app', 'index.md', 'index.html'].map(mounted);
  expect(frames.map((f) => f.props.incognito)).toEqual([false, false, false]);
  // The artifact pages take no third-party cookie; the App frame keeps the Apps card's defaults.
  expect(frames.map((f) => f.props.thirdPartyCookiesEnabled)).toEqual([true, false, false]);
  await post('Synthetic app', 'content');
  expect(mounted('Synthetic app').props.style.opacity).toBe(1);
});

test('iOS: artifact and App previews load side by side, each artifact in its own incognito store', async () => {
  await mount();
  await onScreen('app:app-1', 'doc-1');
  expect(mounted('Synthetic app').props.incognito).toBe(false);
  expect(mounted('index.md').props.incognito).toBe(true);
});

/** Runs the capture timer and lets the capture's promises settle. */
async function capture() {
  await act(async () => {
    jest.advanceTimersByTime(300);
  });
  for (let i = 0; i < 5; i++) await act(async () => {});
}
const snapshot = (label: string) =>
  row(label).findAll((node) => node.props.testID === 'library-snapshot')[0];

test('a drawn page is captured once: the tile shows the picture, drops its frame, and loads nothing when it returns', async () => {
  jest.useFakeTimers();
  try {
    artifacts = [view('snap-1', 'snap.md'), view('snap-2', 'other.md')];
    await mount();
    await onScreen('snap-1');
    await post('snap.md', 'content');
    expect(mounted('snap.md').props.style.opacity).toBe(1);
    await capture();
    expect(frame('snap.md')).toBeUndefined();
    expect(snapshot('snap.md')?.props.source).toEqual({ source: { uri: 'data:image/png;base64,UE5H' } });
    // The glyph stays under the picture.
    expect(glyph(tile('snap.md'))).toBe('doc');

    await onScreen('snap-2');
    await onScreen('snap-1');
    expect(frame('snap.md')).toBeUndefined();
    expect(!!snapshot('snap.md')).toBe(true);
  } finally {
    jest.useRealTimers();
  }
});

test('a blank capture keeps the live frame', async () => {
  jest.useFakeTimers();
  capturedPixels = new Uint8Array([255, 255, 255, 255, 255, 255, 255, 255]);
  try {
    artifacts = [view('blank-1', 'blank.md')];
    await mount();
    await onScreen('blank-1');
    await post('blank.md', 'content');
    await capture();
    expect(mounted('blank.md').props.style.opacity).toBe(1);
    expect(snapshot('blank.md')).toBeUndefined();
  } finally {
    jest.useRealTimers();
  }
});

test('a level with child folders and no loose items lists the folders, not an empty line', async () => {
  artifacts = [];
  apps = [];
  folders = [{ folder_id: 'folder-1', name: 'Reports' }];
  await mount();
  expect(listState.emptyLabel).toBeNull();
  folders = [];
  await act(async () => tree.update(<ArtifactsPage projectId="project-1" onNewChat={noop} />));
  expect(listState.emptyLabel).toBe('Nothing in your library yet');
});

test('an App card says when it cannot open, and opens in a browser', async () => {
  apps = [
    { ...apps[0], app_id: 'app-denied', name: 'Locked app', viewer_can_access: false },
    { ...apps[0], app_id: 'app-off', name: 'Stopped app', desired_state: 'stopped', hosting_type: 'container' },
    apps[0],
  ];
  await mount();
  expect(facts('Locked app')).toBe('Apps · 1h · No access');
  expect(button(row('Locked app')).props.disabled).toBe(true);
  expect(marks('Locked app')).not.toContain('arrow');
  expect(facts('Stopped app')).toBe('Apps · 1h · Suspended');
  expect(facts('Synthetic app')).toBe('Apps · 1h');
  expect(button(row('Synthetic app')).props.disabled).toBe(false);
  expect(marks('Synthetic app')).toContain('arrow');
  // An App has no actions sheet: no button that opens nothing.
  expect(row('Synthetic app').findAllByType('button')).toHaveLength(1);
  expect(appSessions).toEqual([]);
  await act(async () => button(row('Synthetic app')).props.onPress());
  expect(appSessions).toEqual([['project-1', 'app-1']]);
  expect(browserUrls).toEqual(['https://app.example.test/session']);
});

test('a card shows its kind and age, and marks a pinned and a public artifact; a PDF reads PDF', async () => {
  artifacts = [
    view('doc-1', 'notes.md'),
    view('page-1', 'launch.html'),
    { ...view('pdf-1', 'report.pdf'), pinned: true, visibility: 'public' },
    // The server's kind wins over the entry.
    { ...view('deck-1', 'deck.pptx'), kind: 'slides', visibility: 'project' },
  ];
  await mount();
  expect(['notes.md', 'launch.html', 'report.pdf', 'deck.pptx'].map(facts)).toEqual([
    'Docs · 1h',
    'Pages · 1h',
    'PDF · 1h',
    'Slides · 1h',
  ]);
  expect(marks('report.pdf')).toEqual(['pdf', 'pdf', 'pin', 'globe']);
  expect(marks('deck.pptx')).toEqual(['slides', 'slides']);
  expect(button(row('report.pdf')).props.accessibilityLabel).toBe('report.pdf, PDF, 1h, Pinned, Public');
  expect(button(row('deck.pptx')).props.accessibilityLabel).toBe('deck.pptx, Slides, 1h');
});

test('a tap opens the artifact; its named actions button and a long press open its actions, not the artifact', async () => {
  await mount();
  const card = row('report.pdf');
  const actions = card.find((node) => node.type === 'button' && node.props.accessibilityLabel === 'Actions for report.pdf');
  expect(actions.props.accessibilityLabel).toBe('Actions for report.pdf');
  // Beside the card, not inside it: a screen reader reads a button's children as one.
  expect(button(card).findAll((node) => node.props.accessibilityLabel === actions.props.accessibilityLabel)).toHaveLength(0);

  await act(async () => actions.props.onPress());
  expect([acted, opened]).toEqual([['pdf-1'], []]);
  await act(async () => button(card).props.onLongPress());
  expect([acted, opened]).toEqual([['pdf-1', 'pdf-1'], []]);
  await act(async () => button(card).props.onPress());
  expect([acted, opened]).toEqual([['pdf-1', 'pdf-1'], ['pdf-1']]);
});

test('the first load, a failed read and an empty library are three different states', async () => {
  artifacts = [];
  apps = [];
  read = { isPending: true, isError: false };
  await mount();
  expect(listState).toMatchObject({ isLoading: true, errorMessage: null, emptyLabel: null });
  read = { isPending: false, isError: true };
  await act(async () => tree.update(<ArtifactsPage projectId="project-1" onNewChat={noop} />));
  expect(listState).toMatchObject({ isLoading: false, errorMessage: 'Could not load your library.' });
  read = { isPending: false, isError: false };
  await act(async () => tree.update(<ArtifactsPage projectId="project-1" onNewChat={noop} />));
  expect(listState).toMatchObject({
    isLoading: false,
    errorMessage: null,
    emptyLabel: 'Nothing in your library yet',
  });
});
