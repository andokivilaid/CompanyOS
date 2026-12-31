/**
 * KRTX-5873: on iOS, inline code in a message copies as text. The transcript
 * renders through `react-native-uitextview`, whose native view builds its text
 * from the `text` props of its `RNUITextViewChild` spans and turns every other
 * child into an image attachment: a long press on one offers Copy Image, and a
 * selection across it copies U+FFFC instead of the code. This test renders the
 * real markdown (paragraphs and tables) through the library's real JS on the
 * iOS path, with only the two codegen native views as host stand-ins, and reads
 * back what each native view holds. Run with `bun test --isolate`.
 */
import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import { hasReferenceDefinitionOutsideFences } from '@kortix/shared/markdown-math';
import React from 'react';
import { type ReactTestInstance, type ReactTestRenderer, act, create } from 'react-test-renderer';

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
// The stand-ins the assertions find, by reference.
const NativeTextView = host('RNUITextView');
const NativeTextSpan = host('RNUITextViewChild');

mock.module('react-native', () => ({
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios },
  // The binary has the `RNUITextView` native view.
  UIManager: { hasViewManagerConfig: (name: string) => name === 'RNUITextView' },
  StyleSheet: { flatten, create: (s: unknown) => s, hairlineWidth: 1, absoluteFill: {} },
  codegenNativeComponent: (name: string) =>
    name === 'RNUITextView' ? NativeTextView : NativeTextSpan,
  Text: host('rntext'),
  View: host('view'),
  Image: host('image'),
  Pressable: host('pressable'),
  TouchableWithoutFeedback: host('touchable'),
  Linking: { openURL: async () => {} },
  LogBox: { ignoreLogs: noop },
  useWindowDimensions: () => ({ width: 400, height: 800, fontScale: 1 }),
}));
mock.module('react-native-fit-image', () => ({ default: none }));
mock.module('react-native-gesture-handler', () => ({ ScrollView: host('gh-scroll') }));
mock.module('expo-linear-gradient', () => ({ LinearGradient: host('linear-gradient') }));
mock.module('react-native-reanimated', () => ({
  default: { View: host('animated-view') },
  Easing: { bezier: () => 0 },
  useReducedMotion: () => false,
  Keyframe: class {
    duration() {
      return this;
    }
  },
}));
mock.module('@gorhom/bottom-sheet', () => ({
  BottomSheetModal: none,
  BottomSheetView: none,
  TouchableOpacity: none,
}));
mock.module('@expensify/react-native-live-markdown/src/MarkdownTextInput', () => ({
  default: none,
}));
mock.module('expo-haptics', () => ({}));
mock.module('expo-clipboard', () => ({}));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
mock.module('@/lib/icons', () => ({ CopyIcon: none, CaretRightIcon: none, CheckIcon: none }));
mock.module('@/lib/utils/live-markdown-config', () => ({
  markdownParser: noop,
  lightMarkdownStyle: {},
  darkMarkdownStyle: {},
}));
const tokens = (): unknown =>
  new Proxy(() => '#000', {
    get: (_t, key) => (key === Symbol.toPrimitive ? () => '#000' : tokens()),
  });
mock.module('@/lib/utils/theme', () => ({
  MOTION: { easing: { out: [0, 0, 1, 1] }, duration: { moderate: 200 } },
  THEME: tokens(),
  withAlpha: (c: string) => c,
}));
mock.module('@/lib/utils/fonts', () => ({
  FONT_FAMILY: { regular: 'regular', medium: 'medium', semibold: 'semibold' },
}));
mock.module('@/lib/logger', () => ({ log: { error: noop, warn: noop, info: noop } }));
mock.module('@/components/kortix/sheet', () => ({ KortixBottomSheetModal: none }));
mock.module('@/components/ui/button', () => ({ Button: none }));
mock.module('@/components/ui/icon', () => ({ Icon: none }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@kortix/shared', () => ({
  hasReferenceDefinitionOutsideFences,
  isMathFenceLanguage: () => false,
  isMermaidCode: () => false,
  prepareMarkdownForMath: (s: string) => s,
}));
mock.module('@/components/markdown/code-block', () => ({
  CodeBlock: none,
  fenceCode: String,
  fenceLanguage: String,
}));
mock.module('@/components/markdown/math', () => ({
  BlockMath: none,
  InlineMath: host('inline-math'),
}));
mock.module('@/components/markdown/mermaid/MermaidBlock', () => ({ MermaidBlock: none }));
mock.module('@/components/genui/genui-message-block', () => ({ GenuiMessageBlock: none }));
mock.module('@/components/markdown/markdown-image', () => ({
  MarkdownImage: none,
  MarkdownImageGallery: none,
  MarkdownImagesContext: React.createContext(null),
}));
const opened: string[] = [];
mock.module('@/lib/utils/open-link', () => ({
  openLink: async () => {},
  openExternalLink: (href: unknown) => void opened.push(String(href)),
}));

type MarkdownModule = typeof import('@/components/kortix/selectable-markdown');
let SelectableMarkdownText: MarkdownModule['SelectableMarkdownText'];
let MarkdownActionsProvider: typeof import('./inline-code').MarkdownActionsProvider;
let tree: ReactTestRenderer | undefined;

beforeAll(async () => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  ({ SelectableMarkdownText } = await import('@/components/kortix/selectable-markdown'));
  ({ MarkdownActionsProvider } = await import('./inline-code'));
});
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  opened.length = 0;
});

function render(markdown: string, onOpenFile?: (path: string) => void) {
  act(() => {
    tree = create(
      <MarkdownActionsProvider value={{ onOpenFile }}>
        <SelectableMarkdownText isDark={false} isStreaming={false}>
          {markdown}
        </SelectableMarkdownText>
      </MarkdownActionsProvider>,
    );
  });
  if (!tree) throw new Error('Expected the renderer to mount');
  return tree.root;
}

/** Synthetic value with hyphens, as an account-style reference. */
const VALUE = 'DEMO-2244-7788-01';

/**
 * What each native text view holds: the text of its spans in order, and every
 * other native child, which the view draws as an image attachment.
 */
function textViews(root: ReactTestInstance) {
  return root
    .findAll((n) => n.type === NativeTextView)
    .map((view) => ({
      view,
      text: view
        .findAll((n) => n.type === NativeTextSpan)
        .map((span) => span.props.text as string)
        .join(''),
      attachments: view.findAll(
        (n) =>
          typeof n.type === 'string' &&
          String(n.type) !== 'RNUITextView' &&
          String(n.type) !== 'RNUITextViewChild',
      ),
    }));
}

function viewHolding(root: ReactTestInstance, text: string) {
  const views = textViews(root);
  const match = views.find((v) => v.text.includes(text));
  if (!match) {
    const held = views.map((v) => ({ text: v.text, attachments: v.attachments.length }));
    throw new Error(
      `No native text view holds "${text}" as text. They hold: ${JSON.stringify(held)}`,
    );
  }
  return match;
}

/** The first span of `text`. Text beside a code fill has its last letter in a span of its own, which holds the space. */
function spanOf(root: ReactTestInstance, text: string) {
  return root.find((n) => n.type === NativeTextSpan && (n.props.text === text || n.props.text === text.slice(0, -1)));
}

/** Drive the table's container width, then the native width of each hidden measuring cell. */
function layoutTable(root: ReactTestInstance, width: number, cellWidth: number) {
  const frame =
    root.findAll((n) => typeof n.type === 'string' && n.props.testID === 'markdown-table')[0] ??
    root.findAll((n) => String(n.type) === 'gh-scroll')[0];
  act(() => (frame.props.onLayout as (e: unknown) => void)({ nativeEvent: { layout: { width } } }));
  // The measuring cells are not selectable, so they render as React Native's `Text`.
  const probes = root.findAll(
    (n) => String(n.type) === 'rntext' && typeof n.props.onLayout === 'function',
  );
  act(() =>
    probes.forEach((probe) =>
      (probe.props.onLayout as (e: unknown) => void)({
        nativeEvent: { layout: { width: cellWidth } },
      }),
    ),
  );
}

test('inline code in a paragraph is text of the paragraph, not an attachment', () => {
  const root = render(`Reference: \`${VALUE}\` for the form.`);
  const paragraph = viewHolding(root, VALUE);
  expect(paragraph.text).toBe(`Reference: ${VALUE} for the form.`);
  expect(paragraph.attachments).toHaveLength(0);
  expect(paragraph.view.props.selectable).toBe(true);
  // Still drawn as code.
  const code = flatten(spanOf(root, VALUE).props.style);
  expect(code.fontFamily).not.toBe(flatten(spanOf(root, 'Reference: ').props.style).fontFamily);
  expect(code.backgroundColor).toBeDefined();
});

test('a paragraph that opens with inline code holds exactly the code and its text', () => {
  const root = render(`\`${VALUE}\` is the reference.`);
  const paragraph = viewHolding(root, VALUE);
  expect(paragraph.text).toBe(`${VALUE} is the reference.`);
  expect(paragraph.attachments).toHaveLength(0);
});

for (const [mode, width, cellWidth] of [
  ['scrolling', 240, 400],
  ['compact', 600, 60],
] as const) {
  test(`inline code in a ${mode} table cell is text of the cell, not an attachment`, () => {
    const root = render(
      `| Field | Fill in |\n|---|---|\n| Reference | \`${VALUE}\` |\n| Name | Demo Person |`,
    );
    layoutTable(root, width, cellWidth);
    const cell = viewHolding(root, VALUE);
    expect(cell.text).toBe(VALUE);
    expect(cell.attachments).toHaveLength(0);
    expect(textViews(root).flatMap((v) => v.attachments)).toHaveLength(0);
  });
}

test('a URL and a file path in inline code keep their taps', () => {
  const files: string[] = [];
  const root = render(
    'Open `https://example.test/docs` or `src/app.ts`.',
    (path) => void files.push(path),
  );
  expect(viewHolding(root, 'https://example.test/docs').attachments).toHaveLength(0);
  act(() => (spanOf(root, 'https://example.test/docs').props.onPress as () => void)());
  act(() => (spanOf(root, 'src/app.ts').props.onPress as () => void)());
  expect(opened).toEqual(['https://example.test/docs']);
  expect(files).toEqual(['src/app.ts']);
  // The last letter is its own span: it opens the same thing.
  act(() => (root.findAll((n) => n.type === NativeTextSpan && n.props.text === 's').at(-1)!.props.onPress as () => void)());
  expect(files).toEqual(['src/app.ts', 'src/app.ts']);
});

test('inline code inside a link opens the link', () => {
  const root = render(`See [the \`${VALUE}\` page](https://example.test/ref).`);
  const paragraph = viewHolding(root, VALUE);
  expect(paragraph.text).toBe(`See the ${VALUE} page.`);
  expect(paragraph.attachments).toHaveLength(0);
  act(() => (spanOf(root, VALUE).props.onPress as () => void)());
  expect(opened).toEqual(['https://example.test/ref']);
});
