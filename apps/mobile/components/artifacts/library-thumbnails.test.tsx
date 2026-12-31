/**
 * Library row previews (KRTX-5421): the real `ArtifactsPage` and its real
 * thumbnails, slots and content rules. The WebView, the list and the UI
 * primitives are host stubs; the list reports which rows are on screen the
 * way `FlatList` does (`onViewableItemsChanged`).
 */
import { afterEach, beforeAll, beforeEach, expect, jest, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import '@/stores/in-memory-async-storage';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, __DEV__: false });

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
let apps: Array<Record<string, unknown>> = [];
let viewable: ((info: { viewableItems: Array<{ key: string }> }) => void) | undefined;
let listRefresh: (() => Promise<unknown>) | undefined;
let listState: { isLoading?: boolean; errorMessage?: string | null; emptyLabel?: string | null } = {};
let folders: Array<{ folder_id: string; name: string }> = [];
let focusedState = true;
let drawerOpenState = false;
const artifactsPollCalls: Array<{ projectId: string | null; options?: { poll?: boolean } }> = [];
const backHandlers: Array<() => boolean> = [];

const platform = { OS: 'ios' };
/** Android: the binary holds react-native-view-shot's native module. */
let captureModule = false;
mock.module('react-native', () => ({
  View: host('view'),
  ScrollView: host('scrollview'),
  Pressable: host('pressable'),
  Share: { share: async () => ({ action: 'sharedAction' }) },
  Platform: platform,
  TurboModuleRegistry: { get: (name: string) => (name === 'RNViewShot' && captureModule ? {} : null) },
  BackHandler: {
    addEventListener: (_event: string, fn: () => boolean) => {
      backHandlers.push(fn);
      return {
        remove: () => {
          const i = backHandlers.indexOf(fn);
          if (i >= 0) backHandlers.splice(i, 1);
        },
      };
    },
  },
  StyleSheet: {
    absoluteFill: { position: 'absolute' },
    hairlineWidth: 0.5,
    create: <T,>(styles: T) => styles,
  },
}));
mock.module('react-native-reanimated', () => ({
  default: { View: host('animated-view') },
  Easing: { bezier: () => () => 1 },
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => false,
  useSharedValue: (v: number) => ({ value: v }),
  withTiming: (v: number) => v,
}));
mock.module('@/modules/kortix-context-menu', () => ({
  NativeContextMenu: null,
}));
mock.module('@/components/kortix/collapsible-large-header', () => ({
  CollapsibleLargeHeader: Empty,
  CollapsibleLargeTitle: Empty,
  useCollapsibleHeaderScroll: () => ({
    scrollY: { value: 0 },
    onScroll: noop,
    headerInset: 0,
  }),
}));
mock.module('@/components/kortix/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: noop, dialog: null }),
}));
mock.module('@/components/kortix/native-menu-button', () => ({
  NATIVE_MENU_AVAILABLE: false,
  NativeMenuButton: Empty,
}));
mock.module('@/components/kortix/pressable-surface', () => ({
  PressableSurface: host('pressable-surface'),
}));
mock.module('react-native-webview', () => ({
  WebView: (props: Props) => React.createElement('webview', { ...props, testID: 'frame' }),
}));
/** What the next Skia capture reads back: 4 channels a pixel. */
let capturedPixels = new Uint8Array([255, 255, 255, 255, 0, 0, 0, 255]);
let lastEncodeArgs: unknown[] = [];
mock.module('@shopify/react-native-skia', () => ({
  ImageFormat: { JPEG: 3, PNG: 4, WEBP: 6 },
  makeImageFromView: async () => ({
    readPixels: () => capturedPixels,
    encodeToBase64: (...args: unknown[]) => {
      lastEncodeArgs = args;
      return 'SlBFRw==';
    },
    dispose: noop,
  }),
}));
const androidCaptures: string[] = [];
mock.module('react-native-view-shot', () => ({
  captureRef: async (_view: unknown, options: { format: string }) => {
    androidCaptures.push(options.format);
    return options.format === 'raw'
      ? `2:1|${btoa(String.fromCharCode(...capturedPixels))}`
      : 'file:///cache/shot.webp';
  },
}));
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module('expo-router', () => ({ useIsFocused: () => focusedState }));
mock.module('@/components/session/ProjectRoutes', () => ({
  useProjectDrawerOpen: () => drawerOpenState,
}));
mock.module('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: apps,
    isPending: false,
    isFetching: false,
    isError: false,
    refetch: async () => {},
  }),
}));
mock.module('@kortix/sdk/react', () => ({
  useFeatureFlag: () => ({ enabled: true, isLoading: false }),
  useArtifactFolders: () => ({ data: folders, isSuccess: true }),
  useArtifactMutations: () => ({
    updateArtifact: { mutateAsync: async () => {} },
    unshareArtifact: { mutateAsync: async () => {} },
  }),
  useArtifacts: (projectId: string | null, _filter?: unknown, options?: { poll?: boolean }) => {
    artifactsPollCalls.push({ projectId, options });
    return {
      data: read.isPending || read.isError ? undefined : artifacts,
      ...read,
      isFetching: read.isPending,
      refetch: async () => {},
    };
  },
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
    header,
    ...state
  }: typeof listState & {
    header?: React.ReactNode;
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
        {header}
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
  useLiquidGlassAvailable: () => false,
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
  SettingsGroupItem: Pass,
  SettingsRow: ({ leading, label, ...rest }: { leading: React.ReactNode; label: string }) =>
    React.createElement('row', { ...rest, label, testID: 'row' }, leading),
}));
mock.module('@/components/kortix/toast-provider', () => ({ useToast: () => ({ error: noop }) }));
mock.module('@/components/ui/button', () => ({ Button: host('button') }));
mock.module('@/components/ui/context-menu', () => ({
  ContextMenu: Pass,
  ContextMenuTrigger: Pass,
  ContextMenuContent: Empty,
  ContextMenuItem: Empty,
}));
mock.module('@/components/ui/icon', () => ({
  Icon: ({ as }: { as: { glyph: string } }) => React.createElement('glyph', { glyph: as.glyph }),
}));
mock.module('@/components/ui/text', () => ({ Text: Pass }));
const icon = (name: string) => Object.assign(() => null, { glyph: name });
mock.module('@/lib/icons', () => ({
  AppWindowIcon: icon('app'),
  ArrowSquareOutIcon: icon('open-external'),
  ArrowUpRightIcon: icon('external'),
  BooksIcon: icon('books'),
  BrowserIcon: icon('page'),
  CaretDownIcon: icon('caret'),
  CaretRightIcon: icon('caret-right'),
  CaretUpDownIcon: icon('sort'),
  CopyIcon: icon('copy'),
  DotsThreeIcon: icon('dots'),
  ShareNetworkIcon: icon('share'),
  FilePdfIcon: icon('pdf'),
  FileTextIcon: icon('doc'),
  GlobeIcon: icon('globe'),
  HashIcon: icon('canvas'),
  ListBulletsIcon: icon('list'),
  ListIcon: icon('list'),
  PresentationChartIcon: icon('slides'),
  PushPinIcon: icon('pin'),
  SquaresFourIcon: icon('grid'),
  TableIcon: icon('sheet'),
  XIcon: icon('x'),
}));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: Empty }));
mock.module('@/lib/haptics', () => ({
  haptics: { tap: noop, selection: noop, medium: noop, success: noop, warning: noop },
}));
mock.module('@/lib/projects/hooks', () => ({
  projectKeys: { apps: (id: string) => ['apps', id] },
}));
mock.module('@/lib/ui/format', () => ({ formatRelativeTime: () => '1h' }));
mock.module('@/lib/utils/open-link', () => ({ openLink: async () => {} }));
mock.module('@/lib/ui/use-debounced-value', () => ({
  useDebouncedValue: (value: string) => value,
}));
mock.module('@/lib/utils/theme', () => ({
  THEME: {
    light: {
      background: 'hsl(0 0% 100%)',
      foreground: 'hsl(0 0% 12%)',
      border: 'hsl(0 0% 86%)',
      card: 'hsl(0 0% 96%)',
      popover: 'hsl(0 0% 100%)',
      hover: 'hsla(0, 0%, 0%, 0.045)',
    },
    dark: {
      background: 'hsl(0 0% 5%)',
      foreground: 'hsl(0 0% 98%)',
      border: 'hsl(0 0% 18%)',
      card: 'hsl(0 0% 9%)',
      popover: 'hsl(0 0% 9%)',
      hover: 'hsla(0, 0%, 100%, 0.06)',
    },
  },
  withAlpha: (c: string, a: number) => `${c}/${a}`,
}));
let tone: 'light' | 'dark' = 'light';
mock.module('@/lib/utils/tone', () => ({ useTone: () => tone }));
mock.module('@/lib/utils/resolve-local-url', () => ({ resolveLocalUrl: (url: string) => url }));
mock.module('@/stores/artifact-chat-store', () => ({
  useArtifactChatStore: { getState: () => ({ attach: noop }) },
}));
mock.module('@/stores/artifact-viewer-store', () => ({
  useArtifactViewerStore: { getState: () => ({ open: (target: { artifactId: string }) => opened.push(target.artifactId) }) },
}));

let ArtifactsPage: typeof import('./ArtifactsPage').ArtifactsPage;
let tree: ReactTestRenderer;

beforeAll(async () => {
  ({ ArtifactsPage } = await import('./ArtifactsPage'));
});
beforeEach(() => {
  tone = 'light';
  read = { isPending: false, isError: false };
  opened = [];
  acted = [];
  platform.OS = 'ios';
  folders = [];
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
const row = (label: string) =>
  tree.root.find(
    (node) =>
      node.props.testID === 'library-item' &&
      typeof node.props.accessibilityLabel === 'string' &&
      node.props.accessibilityLabel.startsWith(`${label},`)
  );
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

test('every card leads with a 16:9 preview well holding its kind glyph, and off-screen items load nothing', async () => {
  artifacts.push({ ...view('canvas-1', 'Planning canvas'), type: 'canvas' });
  await mount();
  const glyphs = ['index.md', 'index.html', 'report.pdf', 'Planning canvas', 'Synthetic app'].map((label) =>
    glyph(tile(label))
  );
  expect(glyphs).toEqual(['doc', 'page', 'pdf', 'canvas', 'app']);
  const tileStyle = tile('index.md').props.style;
  const flatTileStyle = Array.isArray(tileStyle) ? Object.assign({}, ...tileStyle.filter(Boolean)) : tileStyle;
  expect(flatTileStyle.aspectRatio).toBeCloseTo(16 / 9, 2);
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

test('rows on screen load at most two previews at once on iOS, hidden until their page has drawn', async () => {
  await mount();
  await onScreen('doc-1', 'page-1', 'pdf-1', 'doc-2', 'doc-3', 'app:app-1');
  // A PDF never frames; on iOS at most 2 WebViews load concurrently so doc-2, doc-3 and the App wait.
  expect(
    ['index.md', 'index.html', 'report.pdf', 'notes.md', 'plan.md', 'Synthetic app'].map(
      (l) => !!frame(l)
    )
  ).toEqual([true, true, false, false, false, false]);
  const doc = mounted('index.md');
  expect(doc.props.source).toEqual({ uri: 'https://api.example.test/v1/artifacts/s/token-doc-1/' });
  expect(doc.props.incognito).toBe(true);
  expect(doc.props.style.opacity).toBe(0);
  // The glyph stays under the frame: the tile never changes size.
  expect(glyph(tile('index.md'))).toBe('doc');

  await post('index.md', 'content');
  expect(mounted('index.md').props.style.opacity).toBe(1);
  // Its slot goes to the next row on screen.
  expect(!!frame('notes.md')).toBe(true);
  expect(!!frame('plan.md')).toBe(false);

  await post('index.html', 'content');
  expect(!!frame('plan.md')).toBe(true);
  expect(!!frame('Synthetic app')).toBe(false);

  await post('notes.md', 'content');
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
test('Android: loads one preview at a time; artifact and App previews share cookies safely', async () => {
  platform.OS = 'android';
  await mount();
  await onScreen('app:app-1', 'doc-1', 'page-1');
  // Android caps concurrent preview WebViews to 1 (list order: index.md -> index.html -> Synthetic app).
  expect(['index.md', 'index.html', 'Synthetic app'].map((l) => !!frame(l))).toEqual([
    true,
    false,
    false,
  ]);
  expect(mounted('index.md').props.incognito).toBe(false);
  expect(mounted('index.md').props.thirdPartyCookiesEnabled).toBe(false);

  await post('index.md', 'content');
  expect(mounted('index.md').props.style.opacity).toBe(1);
  expect(mounted('index.html').props.incognito).toBe(false);
  expect(mounted('index.html').props.thirdPartyCookiesEnabled).toBe(false);
  expect(!!frame('Synthetic app')).toBe(false);

  await post('index.html', 'content');
  expect(mounted('Synthetic app').props.incognito).toBe(false);
  // The App frame keeps the Apps card's third-party cookie default.
  expect(mounted('Synthetic app').props.thirdPartyCookiesEnabled).toBe(true);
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

test('a drawn page is captured once as JPEG: the tile shows the picture, drops its frame, and loads nothing when it returns', async () => {
  jest.useFakeTimers();
  lastEncodeArgs = [];
  try {
    artifacts = [view('snap-1', 'snap.md'), view('snap-2', 'other.md')];
    await mount();
    await onScreen('snap-1');
    await post('snap.md', 'content');
    expect(mounted('snap.md').props.style.opacity).toBe(1);
    await capture();
    expect(frame('snap.md')).toBeUndefined();
    expect(lastEncodeArgs).toEqual([3, 75]);
    expect(snapshot('snap.md')?.props.source).toEqual({
      source: { uri: 'data:image/jpeg;base64,SlBFRw==' },
    });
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

test('a picture belongs to its theme: after a Light/Dark switch the page is captured again', async () => {
  jest.useFakeTimers();
  try {
    artifacts = [view('themed-1', 'themed.md')];
    await mount();
    await onScreen('themed-1');
    await post('themed.md', 'content');
    await capture();
    expect(!!snapshot('themed.md')).toBe(true);
    await act(async () => tree.unmount());

    tone = 'dark';
    await mount();
    await onScreen('themed-1');
    expect(snapshot('themed.md')).toBeUndefined();
    expect(!!frame('themed.md')).toBe(true);
    await act(async () => tree.unmount());

    // The light picture is still there for a switch back.
    tone = 'light';
    await mount();
    expect(!!snapshot('themed.md')).toBe(true);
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

test('Android: a drawn page is captured once; a blank page or a binary without the module keeps the live frame', async () => {
  jest.useFakeTimers();
  platform.OS = 'android';
  const drawn = new Uint8Array([255, 255, 255, 255, 0, 0, 0, 255]);
  try {
    for (const [id, module, pixels, formats] of [
      ['droid-1', true, drawn, ['raw', 'webp']],
      ['droid-2', true, new Uint8Array(8).fill(255), ['raw']],
      ['droid-3', false, drawn, []],
    ] as const) {
      captureModule = module;
      capturedPixels = pixels;
      androidCaptures.length = 0;
      artifacts = [view(id, `${id}.md`)];
      await mount();
      await onScreen(id);
      await post(`${id}.md`, 'content');
      await capture();
      expect(androidCaptures).toEqual([...formats]);
      const captured = formats.length === 2;
      expect(!!frame(`${id}.md`)).toBe(!captured);
      expect(snapshot(`${id}.md`)?.props.source).toEqual(
        captured ? { source: { uri: 'file:///cache/shot.webp' } } : undefined
      );
      await act(async () => tree.unmount());
    }
  } finally {
    platform.OS = 'ios';
    captureModule = false;
    capturedPixels = drawn;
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
  expect(listState.emptyLabel).toBe('library.empty');
});

test('an App card says when it cannot open, and opens in a browser', async () => {
  apps = [
    { ...apps[0], app_id: 'app-denied', name: 'Locked app', viewer_can_access: false },
    { ...apps[0], app_id: 'app-off', name: 'Stopped app', desired_state: 'stopped', hosting_type: 'container' },
    apps[0],
  ];
  await mount();
  expect([row('Locked app').props.accessibilityLabel, row('Locked app').props.disabled]).toEqual([
    expect.stringContaining('No access'),
    true,
  ]);
  expect(row('Stopped app').props.accessibilityLabel).toContain('Suspended');
  expect(row('Synthetic app').props.accessibilityLabel).toContain('1h');
  expect(
    row('Synthetic app').findAll((n) => n.props.glyph === 'external').length
  ).toBe(1);
});

test('blurred ArtifactsPage pauses polling without clearing projectId (L5)', async () => {
  focusedState = false;
  artifactsPollCalls.length = 0;
  try {
    await mount();
    expect(artifactsPollCalls.at(-1)).toEqual({ projectId: 'project-1', options: { poll: false } });
  } finally {
    focusedState = true;
  }
});

test('Android BackHandler inside a folder does not attach while blurred or drawer is open (B8)', async () => {
  platform.OS = 'android';
  folders = [{ folder_id: 'folder-1', name: 'Reports' }];
  backHandlers.length = 0;
  try {
    await mount();
    const chip = tree.root.find((node) => node.props.accessibilityLabel === 'Reports');
    await act(async () => chip.props.onPress());
    expect(backHandlers).toHaveLength(1);

    drawerOpenState = true;
    await act(async () => tree.update(<ArtifactsPage projectId="project-1" onNewChat={noop} />));
    expect(backHandlers).toHaveLength(0);

    drawerOpenState = false;
    focusedState = false;
    await act(async () => tree.update(<ArtifactsPage projectId="project-1" onNewChat={noop} />));
    expect(backHandlers).toHaveLength(0);
  } finally {
    platform.OS = 'ios';
    drawerOpenState = false;
    focusedState = true;
  }
});

test('a card names its kind and age, and marks a pinned and a public artifact', async () => {
  artifacts = [
    view('doc-1', 'notes.md'),
    { ...view('pdf-1', 'report.pdf'), pinned: true, visibility: 'public' },
    // The server's kind wins over the entry.
    { ...view('deck-1', 'deck.pptx'), kind: 'slides', visibility: 'project' },
  ];
  await mount();
  const marks = (label: string) =>
    row(label)
      .findAll((node) => typeof node.type === 'string' && typeof node.props.glyph === 'string')
      .map((node) => node.props.glyph);
  expect(row('notes.md').props.accessibilityLabel).toBe('notes.md, library.kind.doc, 1h');
  expect(row('report.pdf').props.accessibilityLabel).toBe(
    'report.pdf, library.kind.pdf, 1h, artifacts.pinned, artifacts.public'
  );
  expect(marks('report.pdf')).toEqual(['pdf', 'pin', 'globe']);
  expect(row('deck.pptx').props.accessibilityLabel).toBe('deck.pptx, library.kind.slides, 1h');
  expect(marks('deck.pptx')).toEqual(['slides']);
});

test('a tap opens the artifact; its actions button and a long press open its actions, not the artifact', async () => {
  artifacts = [view('pdf-1', 'report.pdf')];
  await mount();
  const isActions = (node: ReactTestInstance) =>
    String(node.type) === 'button' && node.props.accessibilityLabel === 'artifacts.actionsFor';
  // Beside the card, not inside it: a screen reader reads a button's children as one.
  expect(row('report.pdf').findAll(isActions)).toHaveLength(0);
  // One for the artifact, none for the App, which has no actions sheet.
  expect(tree.root.findAll(isActions)).toHaveLength(1);

  await act(async () => tree.root.find(isActions).props.onPress());
  await act(async () => row('report.pdf').props.onLongPress());
  expect([acted, opened]).toEqual([['pdf-1', 'pdf-1'], []]);
  await act(async () => row('report.pdf').props.onPress());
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
  expect(listState).toMatchObject({ isLoading: false, errorMessage: 'library.loadError' });
  read = { isPending: false, isError: false };
  await act(async () => tree.update(<ArtifactsPage projectId="project-1" onNewChat={noop} />));
  expect(listState).toMatchObject({ isLoading: false, errorMessage: null, emptyLabel: 'library.empty' });
});
