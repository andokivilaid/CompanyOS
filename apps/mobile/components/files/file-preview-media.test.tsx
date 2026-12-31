/**
 * Video and audio in the file sheet (KRTX-5753): the sheet streams the file to
 * a cache file and plays it in the native player (`expo-video`, drawn as a
 * `video` host element by `lib/testing/expo-video-mock.ts`). A file the player
 * cannot decode, a deleted file and an asleep sandbox each say so; none leaves
 * a blank viewer or a loader that never ends. Native surfaces are host stand-ins.
 */
import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import type { FakeVideoPlayer } from '@/lib/testing/expo-video-mock';
import { mockMediaPager, pagerHosts } from '@/lib/testing/media-pager-mock';
import React from 'react';
import { type ReactTestInstance, type ReactTestRenderer, act, create } from 'react-test-renderer';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host =
  (name: string) =>
  ({ children, ...props }: HostProps) =>
    React.createElement(name, props, children);
const none = () => null;
const SANDBOX = 'https://sandbox.example/v1/p/synthetic/8000';

mock.module('@/components/markdown/markdown-parse', () => ({ MARKDOWN_IT: { parse: () => [] } }));
const platform = { OS: 'ios' };
mockMediaPager();
mock.module('react-native', () => ({
  ...pagerHosts,
  Platform: platform,
  View: host('view'),
  Image: host('image'),
  ScrollView: host('scroll'),
  Pressable: host('pressable'),
  StyleSheet: { absoluteFill: {} },
  useWindowDimensions: () => ({ width: 400, height: 800 }),
}));
mock.module('react-native-webview', () => ({ WebView: host('webview') }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'dark' }) }));
mock.module('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
/** Every cache file the preview deleted. */
const deleted: string[] = [];
mock.module('expo-file-system/legacy', () => ({
  deleteAsync: async (uri: string) => {
    deleted.push(uri);
  },
}));
mock.module('@/components/markdown/mermaid/MermaidBlock', () => ({ MermaidBlock: none }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/components/markdown/markdown-text', () => ({ MarkdownText: host('text') }));
mock.module('@/components/ui/icon', () => ({ Icon: none }));
mock.module('@/components/ui/button', () => ({ Button: host('button') }));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: host('loader') }));
mock.module('@/components/kortix/selectable-markdown', () => ({
  SelectableMarkdownText: host('markdown'),
}));
const THEME_COLORS = {
  background: 'bg',
  foreground: 'fg',
  card: 'card',
  border: 'border',
  destructive: 'red',
  muted: 'muted',
  mutedForeground: 'mfg',
};
mock.module('@/lib/utils/theme', () => ({
  THEME: { light: THEME_COLORS, dark: THEME_COLORS },
  withAlpha: (color: string) => color,
  MOTION: {
    duration: { fast: 100, normal: 150, moderate: 200, slow: 300, slower: 500 },
    easing: {
      default: [0.2, 0, 0, 1],
      in: [0.4, 0, 1, 1],
      out: [0, 0, 0.2, 1],
      inOut: [0.4, 0, 0.2, 1],
    },
  },
}));
mock.module('react-native-reanimated', () => ({
  default: { View: host('animated') },
  Easing: { bezier: (...curve: number[]) => curve, out: () => 0, cubic: 0 },
  runOnJS: (fn: () => void) => fn,
  useSharedValue: (value: unknown) => React.useRef({ value }).current,
  useAnimatedStyle: () => ({}),
  withTiming: (to: number, _config: unknown, done?: (finished: boolean) => void) => {
    done?.(true);
    return to;
  },
  useReducedMotion: () => false,
}));
mock.module('@/lib/utils/mono-font', () => ({ MONO_FONT_FAMILY: 'mono' }));
mock.module('@/lib/logger', () => ({ log: { error: none, warn: none } }));
mock.module('@/lib/utils/open-link', () => ({ openLink: async () => {} }));
mock.module('@/lib/utils/html-embed', () => ({
  HTML_SANITIZER_SCRIPT: '',
  decidePreviewNavigation: () => 'allow',
  escapeForInlineScript: (s: string) => s,
}));
mock.module('@/lib/icons', () =>
  Object.fromEntries(
    [
      'FileTextIcon',
      'MusicNotesIcon',
      'WarningCircleIcon',
      'InfoIcon',
      'DownloadSimpleIcon', 'ExportIcon', 'ShareNetworkIcon',
      'PlusIcon',
      'CaretRightIcon',
      'CheckIcon',
      'CopyIcon',
      'PlayIcon',
    ].map((name) => [name, none]),
  ),
);
/** Every file read the sheet started, by kind and path. */
const reads: (string | undefined)[] = [];
/** What the next cache download does: a status to fail with, or undefined to succeed. */
let downloadFails: number | undefined;
/** The bytes a blob read returns, base64; undefined: the read is still loading. */
let blobBase64: string | undefined;
/** The size a read reports. */
let fileSize = 4096;
mock.module('@/lib/files/hooks', () => ({
  useSandboxFileContent: (_url: string | undefined, path: string | undefined) => {
    reads.push(path && `text:${path}`);
    return { data: undefined, isLoading: false, error: null, refetch: none };
  },
  useSandboxFileDataUrl: (
    _url: string | undefined,
    path: string | undefined,
    name: string,
    tooLarge: (size: number | undefined) => boolean,
  ) => {
    reads.push(path && `blob:${path}`);
    if (!path || !blobBase64) return { data: undefined, isLoading: !!path, error: null, refetch: none };
    // A file with no known type: an empty media type, as React Native's reader writes it.
    const dataUrl = `data:${name.endsWith('.pdf') ? 'application/pdf' : ''};base64,${blobBase64}`;
    return {
      data: tooLarge(fileSize) ? { size: fileSize } : { size: fileSize, dataUrl },
      isLoading: false,
      error: null,
      refetch: none,
    };
  },
  downloadSandboxFileToCache: async () => 'file:///cache/download',
  downloadSandboxFileForPreview: async (_url: string, path: string) => {
    reads.push(`file:${path}`);
    // The real helper's error for a non-200 answer (`lib/files/hooks.ts`).
    if (downloadFails) throw new Error(`Failed to download file: ${downloadFails}`);
    return { uri: `file:///cache/preview-${path.split('/').pop()}`, size: fileSize };
  },
}));
mock.module('@/components/kortix/pinned-bar', () => ({
  PinnedBar: host('bar'),
  usePinnedBarInset: () => 56,
}));
mock.module('@/components/kortix/sheet', () => ({
  CopyContentButton: none,
  KortixBottomSheetModal: host('sheet'),
}));
/** Every toast the sheet showed, as `success: …` / `error: …`. */
const toasts: string[] = [];
mock.module('@/components/kortix/toast-provider', () => ({
  useToast: () => ({
    success: (text: string) => toasts.push(`success: ${text}`),
    error: (text: string) => toasts.push(`error: ${text}`),
  }),
}));
mock.module('@/components/session/tool/shared/tool-icons', () => ({
  showFileTypeIcon: () => none,
}));
/** What the device save answers next (`lib/files/save-to-device`); saved when empty. */
const saveAnswers: Array<() => Promise<unknown>> = [];
const saves: Array<{ uri: string; name: string }> = [];
mock.module('@/lib/files/photos', () => ({ canShare: () => true, shareFile: async () => {},
  saveToPhone: async (uri: string, name: string) => {
    saves.push({ uri, name });
    return (await saveAnswers.shift()?.()) ?? { status: 'saved', name, folder: 'Downloads' };
  },
}));
mock.module('@/lib/haptics', () => ({
  haptics: { tap: none, selection: none, success: none, warning: none },
}));
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

let FilePreviewBody: typeof import('./FilePreviewSheet').FilePreviewBody;
let FilePreview: typeof import('./FilePreviewRenderers').FilePreview;
let FilePreviewType: typeof import('@/lib/files/preview-type').FilePreviewType;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ FilePreviewBody } = await import('./FilePreviewSheet'));
  ({ FilePreview } = await import('./FilePreviewRenderers'));
  ({ FilePreviewType } = await import('@/lib/files/preview-type'));
});

let tree: ReactTestRenderer | undefined;
afterEach(async () => {
  await act(async () => tree?.unmount());
  tree = undefined;
  reads.length = 0;
  deleted.length = 0;
  downloadFails = undefined;
  blobBase64 = undefined;
  fileSize = 4096;
  platform.OS = 'ios';
  toasts.length = 0;
  saveAnswers.length = 0;
  saves.length = 0;
});

async function open(path: string) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  await act(async () => {
    tree = create(
      <FilePreviewBody
        file={{ name, path }}
        sandboxUrl={SANDBOX}
        onCopyTextChange={none}
        onAdd={none}
      />,
    );
  });
}
function root(): ReactTestInstance {
  if (!tree) throw new Error('nothing rendered');
  return tree.root;
}
const all = (type: string) => root().findAll((node) => node.type === type);
const texts = () =>
  all('text').map((node) => ([] as unknown[]).concat(node.props.children).join(''));
/** The one native player on screen. */
function player(): FakeVideoPlayer {
  const [video] = all('video');
  if (!video) throw new Error('no player on screen');
  return video.props.player;
}
const button = (label: string): ReactTestInstance =>
  root().find(
    (node) =>
      node.type === 'button' &&
      node.findAll((child) => child.type === 'text' && child.props.children === label).length > 0,
  );

test('an MP4 streams to a cache file and plays in the native player, with no text or blob read', async () => {
  await open('/workspace/out/demo.mp4');
  expect(reads.filter(Boolean)).toEqual(['file:/workspace/out/demo.mp4']);
  const videos = all('video');
  expect(videos).toHaveLength(1);
  expect(videos[0]?.props).toMatchObject({
    // Not before the video can play.
    nativeControls: false,
    fullscreenOptions: { enable: true },
    contentFit: 'contain',
    accessibilityLabel: 'Video player: demo.mp4',
  });
  expect(player().source).toBe('file:///cache/preview-demo.mp4');
  // The player loads: a loader over the frame until it can play.
  expect(all('loader')).toHaveLength(1);
  await act(async () => player().emit('statusChange', { status: 'readyToPlay' }));
  expect(all('loader')).toHaveLength(0);
  expect(all('video')[0]?.props.nativeControls).toBe(true);
  // Android reports a finished video as `idle`: the frame stays, with no loader over it.
  await act(async () => player().emit('statusChange', { status: 'idle' }));
  expect(all('loader')).toHaveLength(0);
  expect(all('video')).toHaveLength(1);
  // A portrait picture: the frame takes its ratio.
  await act(async () =>
    player().emit('videoTrackChange', { videoTrack: { size: { width: 720, height: 1280 } } }),
  );
  const frame = all('view').find(
    (node) =>
      node.findAll((child) => child.type === 'video').length > 0 && node.props.style?.aspectRatio,
  );
  expect(frame?.props.style.aspectRatio).toBe(720 / 1280);
  // Download and Add to chat stay.
  expect(button('Download').props.disabled).toBe(false);
  expect(button('Add to chat').props.disabled).toBe(false);
});

test('Download saves the MP4: a cancel or a failure releases the button, and a retry saves', async () => {
  await open('/workspace/out/demo.mp4');
  const press = () => act(async () => (button('Download').props.onPress as () => void)());

  // The export panel is open: Download waits with a loader, and a second tap does nothing.
  let closePanel: (answer: unknown) => void = none;
  saveAnswers.push(
    () =>
      new Promise((resolve) => {
        closePanel = resolve;
      }),
  );
  await press();
  expect(button('Download').props.disabled).toBe(true);
  expect(button('Download').props.accessibilityLabel).toBe('Downloading');
  // Cancel: no false success, Download is usable again.
  await act(async () => closePanel({ status: 'cancelled' }));
  expect(button('Download').props.disabled).toBe(false);
  expect(toasts).toEqual([]);

  // A failed save shows the error and releases the button.
  saveAnswers.push(async () => {
    throw new Error('ERR_EXPORT_FAILED');
  });
  await press();
  expect(toasts).toEqual(['error: Unable to download the file. Try again.']);
  expect(button('Download').props.disabled).toBe(false);

  // The retry saves the file under its own name.
  await press();
  expect(toasts.at(-1)).toBe('success: Saved to Downloads');
  expect(saves).toEqual(Array(3).fill({ uri: 'file:///cache/download', name: 'demo.mp4' }));
  // Add to chat is untouched throughout.
  expect(button('Add to chat').props.disabled).toBe(false);
});

test('closing deletes the cache file, and opening again plays again', async () => {
  await open('/workspace/out/demo.mp4');
  await act(async () => tree?.unmount());
  tree = undefined;
  expect(deleted).toEqual(['file:///cache/preview-demo.mp4']);
  await open('/workspace/out/demo.mp4');
  expect(reads.filter(Boolean)).toEqual([
    'file:/workspace/out/demo.mp4',
    'file:/workspace/out/demo.mp4',
  ]);
  expect(player().source).toBe('file:///cache/preview-demo.mp4');
});

test('audio plays in the same player, under its name', async () => {
  await open('/workspace/out/voice.mp3');
  expect(reads.filter(Boolean)).toEqual(['file:/workspace/out/voice.mp3']);
  expect(all('video')[0]?.props.accessibilityLabel).toBe('Audio player: voice.mp3');
  expect(texts()).toContain('voice.mp3');
});

test('a format the device cannot play says so, and Download stays usable', async () => {
  await open('/workspace/out/clip.mkv');
  await act(async () => player().emit('statusChange', { status: 'error' }));
  expect(all('video')).toHaveLength(0);
  expect(all('loader')).toHaveLength(0);
  expect(texts()).toEqual(
    expect.arrayContaining(['Failed to play video', 'Try downloading the file instead']),
  );
  expect(button('Download').props.disabled).toBe(false);
});

test('a deleted video says it is gone, with no blob read and no endless loader', async () => {
  downloadFails = 404;
  await open('/workspace/out/gone.mp4');
  expect(reads.filter(Boolean)).toEqual(['file:/workspace/out/gone.mp4']);
  expect(all('video')).toHaveLength(0);
  expect(all('loader')).toHaveLength(0);
  expect(texts()).toContain('This file is no longer in the sandbox. It was moved or deleted.');
});

test('an asleep sandbox offers Try again, which downloads the video again', async () => {
  downloadFails = 503;
  await open('/workspace/out/demo.mp4');
  expect(texts()).toContain('The sandbox did not answer. It may be asleep or starting up.');
  expect(button('Download').props.disabled).toBe(false);
  downloadFails = undefined;
  await act(async () => (button('Try again').props.onPress as () => void)());
  expect(reads.filter(Boolean)).toEqual([
    'file:/workspace/out/demo.mp4',
    'file:/workspace/out/demo.mp4',
  ]);
  expect(player().source).toBe('file:///cache/preview-demo.mp4');
});

test('a PDF and a DOCX open in their renderers instead of the file card', async () => {
  await open('/workspace/out/report.pdf');
  // iOS reads the PDF from a cache file into the native WebView viewer.
  expect(reads.filter(Boolean)).toEqual(['file:/workspace/out/report.pdf']);
  expect(all('webview').map((node) => node.props.source)).toEqual([
    { uri: 'file:///cache/preview-report.pdf' },
  ]);
  await act(async () => tree?.unmount());
  tree = undefined;
  reads.length = 0;
  await open('/workspace/out/brief.docx');
  // DOCX reads the bytes for mammoth.js; the renderer waits on them.
  expect([...new Set(reads.filter(Boolean))]).toEqual(['blob:/workspace/out/brief.docx']);
  expect(all('loader')).toHaveLength(1);
  expect(texts()).not.toContain('brief.docx');
});

test.each([
  // Android's WebView stays blank, with no error, on a page that carries more than about 10 MB.
  ['android', 9, 'report.pdf', 'draws'],
  ['android', 12, 'report.pdf', 'too large'],
  ['android', 12, 'brief.docx', 'too large'],
  ['android', 12, 'forecast.xlsx', 'too large'],
  ['ios', 12, 'report.pdf', 'draws'],
  ['ios', 12, 'forecast.xlsx', 'draws'],
  ['ios', 16, 'report.pdf', 'too large'],
])('%s: a %d MB %s %s', async (os, megabytes, name, outcome) => {
  platform.OS = os;
  fileSize = megabytes * 1024 * 1024;
  blobBase64 = 'UEsDBBQAAAA=';
  await open(`/workspace/out/${name}`);
  expect(all('webview')).toHaveLength(outcome === 'draws' ? 1 : 0);
  const refusal = 'This file is too large to preview. Download it instead.';
  expect(texts().includes(refusal)).toBe(outcome === 'too large');
  expect(button('Download').props.disabled).toBe(false);
});

test('a caller with no media file (the repo Files page reads text only) gets the fallback, not a loader', async () => {
  await act(async () => {
    tree = create(
      <FilePreview
        content=""
        fileName="clip.mp4"
        previewType={FilePreviewType.VIDEO}
        filePath="clip.mp4"
      />,
    );
  });
  expect(all('video')).toHaveLength(0);
  expect(all('loader')).toHaveLength(0);
  expect(texts()).toEqual(expect.arrayContaining(['clip.mp4', 'Preview not available']));
});

test.each([
  [
    'forecast.xlsx',
    'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js',
    'Loading spreadsheet',
  ],
  [
    'review.pptx',
    'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.2/jszip.min.js',
    'Loading presentation',
  ],
  [
    'bundle.zip',
    'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.2/jszip.min.js',
    'Loading archive',
  ],
  [
    'plugin.jar',
    'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.2/jszip.min.js',
    'Loading archive',
  ],
  [
    'inventory.sqlite',
    'https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.17.0/sql-wasm.js',
    'Loading database',
  ],
])(
  '%s reads its bytes and opens in its WebView page, not the file card',
  async (name, library, loading) => {
    blobBase64 = 'UEsDBBQAAAA=';
    await open(`/workspace/out/${name}`);
    expect([...new Set(reads.filter(Boolean))]).toEqual([`blob:/workspace/out/${name}`]);
    const pages = all('webview');
    expect(pages).toHaveLength(1);
    const html: string = pages[0]?.props.source.html;
    expect(html).toContain(`<script src="${library}" integrity="sha384-`);
    expect(html).toContain(loading);
    expect(html).toContain("atob('UEsDBBQAAAA=')");
    // The card's name and kind are gone; Download and Add to chat stay.
    expect(texts()).not.toContain(name);
    expect(button('Download').props.disabled).toBe(false);
    expect(button('Add to chat').props.disabled).toBe(false);
  },
);

test('a spreadsheet still loading shows the loader, and a tar keeps the file card with nothing read', async () => {
  await open('/workspace/out/forecast.xlsx');
  expect(all('loader')).toHaveLength(1);
  expect(all('webview')).toHaveLength(0);
  await act(async () => tree?.unmount());
  tree = undefined;
  reads.length = 0;
  await open('/workspace/out/logs.tar');
  expect(reads.filter(Boolean)).toEqual([]);
  expect(texts()).toContain('logs.tar');
  expect(button('Download').props.disabled).toBe(false);
});

test.each(['brief.docx', 'forecast.xlsx', 'inventory.sqlite'])(
  'the repo Files page (text only, no sandbox URL) gives %s the fallback, not a loader that never ends',
  async (name) => {
    const { getFilePreviewType } = await import('@/lib/files/preview-type');
    await act(async () => {
      tree = create(
        <FilePreview
          content="PK"
          fileName={name}
          previewType={getFilePreviewType(name)}
          filePath={name}
        />,
      );
    });
    expect(all('webview')).toHaveLength(0);
    expect(all('loader')).toHaveLength(0);
    expect(texts()).toEqual(expect.arrayContaining([name, 'Preview not available']));
  },
);

test('a gallery: one page per file, the counter, and a swipe that opens the next one and stops the video', async () => {
  const items = ['clip.mp4', 'fox.png', 'end.mp4'].map((name) => ({
    key: name,
    name,
    path: `/workspace/${name}`,
    kind: name.endsWith('.mp4') ? ('video' as const) : ('image' as const),
  }));
  const turned: number[] = [];
  const body = (index: number) => (
    <FilePreviewBody
      file={{ name: items[index]!.name, path: items[index]!.path }}
      pager={{ items, index, onIndexChange: (next) => turned.push(next), onZoomChange: none }}
      sandboxUrl={SANDBOX}
      onCopyTextChange={none}
    />
  );
  await act(async () => {
    tree = create(body(0));
  });
  expect(texts()).toContain('1 of 3');
  // The tapped video plays; the picture beside it loads; the video two pages on waits.
  const clip = player();
  expect(clip.playing).toBe(true);
  expect(reads.filter(Boolean)).toEqual(['file:/workspace/clip.mp4', 'file:/workspace/fox.png']);

  await act(async () => all('pager')[0]!.props.onScroll({ nativeEvent: { contentOffset: { x: 400 } } }));
  expect(turned).toEqual([1]);
  await act(async () => tree!.update(body(1)));
  expect(texts()).toContain('2 of 3');
  expect(clip.playing).toBe(false);

  // A video reached by a swipe waits for its Play button, then shows the system controls.
  await act(async () => tree!.update(body(2)));
  const last = all('video').at(-1)!;
  const end = last.props.player as FakeVideoPlayer;
  expect(end.playing).toBe(false);
  expect(last.props.nativeControls).toBe(false);
  await act(async () => end.emit('statusChange', { status: 'readyToPlay' }));
  const play = root().find((node) => (node.type as unknown) === 'pressable' && node.props.accessibilityLabel === 'Play end.mp4');
  await act(async () => (play.props.onPress as () => void)());
  expect(end.playing).toBe(true);
  expect(all('video').at(-1)!.props.nativeControls).toBe(true);
});

test('a video opened again goes on where it stopped, and never plays its start first', async () => {
  const { MediaPreview } = await import('./file-preview-documents');
  const show = (resumeKey: string) =>
    act(async () => {
      tree = create(<MediaPreview uri="file:///cache/clip.mp4" audio={false} fileName="clip.mp4" autoPlay resumeKey={resumeKey} />);
    });
  await show('clip');
  expect(player().playing).toBe(true);
  player().duration = 60;
  await act(async () => player().emit('timeUpdate', { currentTime: 12 }));
  await act(async () => tree?.unmount());
  await show('clip');
  expect(player().playing).toBe(false);
  await act(async () => player().emit('statusChange', { status: 'readyToPlay' }));
  expect([player().currentTime, player().playing]).toEqual([12, true]);
  // Another video starts at its start.
  await act(async () => tree?.unmount());
  await show('other');
  expect([player().currentTime, player().playing]).toEqual([0, true]);
});
