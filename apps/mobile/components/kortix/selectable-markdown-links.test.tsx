/**
 * Taps on links in a saved message (KRTX-6257): the real markdown renderer, the
 * real link handler and the real Artifact viewer store. Only the native views
 * and the two OS calls that open a browser or another app are stand-ins.
 */
import { afterEach, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { useArtifactViewerStore } from '@/stores/artifact-viewer-store';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) =>
  function NativeHost({ children, ...props }: HostProps) {
    return React.createElement(name, props, children);
  };
const none = () => null;
const noop = () => {};
const flatten = (style: unknown): Record<string, unknown> =>
  Array.isArray(style)
    ? Object.assign({}, ...style.map(flatten))
    : ((style ?? {}) as Record<string, unknown>);

// Any theme token path resolves; this test reads no colour value.
const tokens = (): unknown =>
  new Proxy(() => '#000', {
    get: (_t, key) => (key === Symbol.toPrimitive ? () => '#000' : tokens()),
  });

/** Every URL handed to the in-app browser or to the OS. */
const left: string[] = [];

mock.module('react-native', () => ({
  Platform: { OS: 'android', select: (o: Record<string, unknown>) => o.android ?? o.default },
  UIManager: { hasViewManagerConfig: () => false },
  StyleSheet: { flatten, create: (s: unknown) => s, hairlineWidth: 1, absoluteFill: {} },
  Text: host('rntext'),
  View: host('view'),
  Image: host('image'),
  Pressable: host('pressable'),
  TouchableWithoutFeedback: host('touchable'),
  Linking: { openURL: async (url: string) => void left.push(url) },
  LogBox: { ignoreLogs: noop },
  useWindowDimensions: () => ({ width: 400, height: 800, fontScale: 1 }),
}));
mock.module('expo-web-browser', () => ({
  openBrowserAsync: async (url: string) => void left.push(url),
}));
mock.module('react-native-uitextview', () => ({ UITextView: none }));
mock.module('react-native-fit-image', () => ({ default: none }));
mock.module('react-native-gesture-handler', () => ({ ScrollView: host('gh-scroll') }));
mock.module('react-native-reanimated', () => ({
  default: { View: host('animated-view') },
  Easing: { bezier: () => 0 },
  Keyframe: class {
    duration() {
      return this;
    }
  },
}));
mock.module('expo-haptics', () => ({}));
mock.module('expo-clipboard', () => ({}));
mock.module('expo-linear-gradient', () => ({ LinearGradient: none }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('@/lib/utils/theme', () => ({
  MOTION: { easing: { out: [0, 0, 1, 1] }, duration: { moderate: 200 } },
  THEME: tokens(),
  withAlpha: (color: string) => color,
}));
mock.module('@/lib/utils/fonts', () => ({ FONT_FAMILY: {} }));
mock.module('@/lib/icons', () => ({ CaretRightIcon: none, CheckIcon: none, CopyIcon: none }));
mock.module('@/components/kortix/sheet', () => ({ KortixBottomSheetModal: none }));
mock.module('@/components/ui/button', () => ({ Button: none }));
mock.module('@/components/ui/icon', () => ({ Icon: none }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/components/markdown/ios-selection-fallback', () => ({
  IOSSelectableMarkdown: none,
}));
mock.module('@/components/markdown/code-block', () => ({
  CodeBlock: none,
  fenceCode: String,
  fenceLanguage: String,
}));
mock.module('@/components/markdown/math', () => ({ BlockMath: none, InlineMath: none }));
mock.module('@/components/markdown/markdown-image', () => ({
  MarkdownImage: none,
  MarkdownImageGallery: none,
  MarkdownImagesContext: React.createContext(null),
}));

const PROJECT = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const ARTIFACT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const PATH = `/workspaces/${PROJECT}/artifacts/${ARTIFACT}`;

let SelectableMarkdownText: typeof import('./selectable-markdown').SelectableMarkdownText;
let tree: ReactTestRenderer | undefined;

beforeAll(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  ({ SelectableMarkdownText } = await import('./selectable-markdown'));
});
beforeEach(() => useArtifactViewerStore.getState().setProjectId(PROJECT));
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  left.length = 0;
  useArtifactViewerStore.getState().reset();
});

/** Taps `[Open the workshop notes](href)`; returns the Artifact the viewer shows. */
function tap(href: string) {
  act(() => {
    tree = create(
      <SelectableMarkdownText isDark={false} isStreaming={false}>
        {`Done. [Open the workshop notes](${href})`}
      </SelectableMarkdownText>
    );
  });
  const link = tree?.root.find(
    (node) => String(node.type) === 'rntext' && node.props.accessibilityRole === 'link'
  );
  act(() => link?.props.onPress());
  return useArtifactViewerStore.getState().target;
}

test.each([
  ['the full link', `https://kortix.com${PATH}`],
  ['the root-relative link', PATH],
  ['the root-relative /projects alias', `/projects/${PROJECT}/artifacts/${ARTIFACT}`],
  ['a root-relative link with a query and hash', `${PATH}/?from=chat#top`],
])('%s to an Artifact of this workspace opens the viewer, not a browser', (_name, href) => {
  expect(tap(href)).toEqual({ projectId: PROJECT, artifactId: ARTIFACT });
  expect(left).toEqual([]);
});

test.each([
  ["another workspace's Artifact path", `/workspaces/${OTHER}/artifacts/${ARTIFACT}`],
  ['an ordinary root-relative path', `/workspaces/${PROJECT}/sessions/${ARTIFACT}`],
  ['a public share path', `/share/artifact/${ARTIFACT}`],
  ['a signed content path', `/v1/artifacts/s/token${PATH}`],
  ['a path that only ends in an Artifact path', `/docs${PATH}`],
  ['a path that climbs to another Artifact', `${PATH}/../${OTHER}`],
  ['a path without its leading slash', PATH.slice(1)],
  ['a protocol-relative URL', `//evil.example${PATH}`],
  ['a backslash protocol-relative URL', `/\\evil.example${PATH}`],
  ['an app scheme', `kortix://app${PATH}`],
])('%s opens neither the viewer nor a browser', (_name, href) => {
  expect(tap(href)).toBeNull();
  expect(left).toEqual([]);
});

test.each([
  ['a website', 'https://example.com/report'],
  ["another workspace's full link", `https://kortix.com/workspaces/${OTHER}/artifacts/${ARTIFACT}`],
  ['a public share link', `https://kortix.com/share/artifact/${ARTIFACT}`],
  ['a mail address', 'mailto:team@example.com'],
])('%s still leaves the app', (_name, href) => {
  expect(tap(href)).toBeNull();
  expect(left).toEqual([href]);
});
