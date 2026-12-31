/**
 * KRTX-5816: on iOS a code block, its full-screen sheet (title `text` for an
 * unlabelled fence), the tool code card and the plain-text preview select a
 * range of their text natively. They render through `react-native-uitextview`,
 * whose native view builds its text only from the `text` props of its
 * `RNUITextViewChild` spans. This test runs the library's real JS on the iOS
 * path, with only the two codegen native views as host stand-ins, and reads
 * back that text: it must be the whole source, line breaks included.
 * Run with `bun test --isolate`.
 */
import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) =>
  function NativeHost({ children, ...props }: HostProps) {
    return React.createElement(name, props, children);
  };
const none = () => null;
const noop = () => {};
// The stand-ins the assertions find, by reference.
const NativeTextView = host('RNUITextView');
const NativeTextSpan = host('RNUITextViewChild');
const Pressable = host('pressable');
const CopyContentButton = host('copy-content');
const Sheet = ({ children, title, titleTrailing }: HostProps & { titleTrailing?: React.ReactNode }) =>
  React.createElement('sheet', { title }, titleTrailing, children);
const flatten = (style: unknown): Record<string, unknown> =>
  Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : ((style ?? {}) as Record<string, unknown>);

mock.module('react-native', () => ({
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios },
  // The binary has the `RNUITextView` native view.
  UIManager: { hasViewManagerConfig: (name: string) => name === 'RNUITextView' },
  StyleSheet: { flatten, create: (s: unknown) => s },
  codegenNativeComponent: (name: string) => (name === 'RNUITextView' ? NativeTextView : NativeTextSpan),
  Text: host('rntext'),
  View: host('view'),
  Pressable,
  ScrollView: host('scroll'),
}));
mock.module('react-native-gesture-handler', () => ({ ScrollView: host('gh-scroll') }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('@/components/kortix/sheet', () => ({
  KortixBottomSheetModal: Sheet,
  CopyContentButton,
}));
mock.module('@/components/kortix/sheet-parts', () => ({ SheetScrollView: host('sheet-scroll') }));
mock.module('@/components/ui/icon', () => ({ Icon: none }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/components/ui/badge', () => ({ Badge: none }));
mock.module('@/components/session/tool/shared/surface', () => ({
  ToolDetailContext: React.createContext(null),
  ToolCopyButton: none,
  ToolScroll: host('tool-scroll'),
  useToolCardFrame: () => ({}),
  useToolCardPad: () => ({}),
  useToolIndent: () => 0,
}));
mock.module('@/lib/utils/fonts', () => ({ FONT_FAMILY: { regular: 'regular', medium: 'medium', semibold: 'semibold' }, MONO_FONT_FAMILY: 'mono' }));
mock.module('@/lib/haptics', () => ({ haptics: { tap: noop } }));
mock.module('@/lib/icons', () => ({ ArrowsOutSimpleIcon: none, FileTextIcon: none }));
mock.module('@/components/markdown/copy-button', () => ({ CopyButton: host('copy-button') }));
const tokens = (): unknown =>
  new Proxy(() => '#000', { get: (_t, key) => (key === Symbol.toPrimitive ? () => '#000' : tokens()) });
mock.module('@/lib/utils/theme', () => ({ THEME: tokens(), withAlpha: (c: string) => c, MOTION: tokens() }));
mock.module('@/lib/utils/tone', () => ({ useTone: () => 'light' }));
// Two coloured tokens per non-empty line, as Shiki splits a line.
mock.module('@/lib/highlight/use-code-tokens', () => ({
  useCodeTokens: (code: string) => ({
    highlighted: true,
    lines: code.split('\n').map((line) => {
      const half = Math.ceil(line.length / 2);
      return line ? [{ content: line.slice(0, half), color: 'a' }, { content: line.slice(half), color: 'b' }] : [];
    }),
  }),
}));
mock.module('@/lib/highlight/shiki', () => ({ ensureLanguage: async () => {} }));
// The file preview module's other renderers, not under test.
mock.module('@/components/markdown/mermaid/MermaidBlock', () => ({ MermaidBlock: none }));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: none }));
mock.module('@/components/kortix/selectable-markdown', () => ({ SelectableMarkdownText: host('markdown') }));
mock.module('@/components/files/file-preview-webview', () => ({
  FilePreviewBottomInsetContext: React.createContext(0),
  PreviewWebView: none,
  constructHtmlPreviewUrl: () => null,
  usePreviewNavigationGuard: () => noop,
}));
mock.module('@/components/files/file-preview-documents', () => ({
  ImagePreview: none,
  PdfPreview: none,
  DocumentPreview: none,
  MediaPreview: none,
}));
mock.module('@/components/markdown/markdown-parse', () => ({ MARKDOWN_IT: { parse: () => [] } }));
mock.module('@/components/files/file-preview-html', () => ({ generateHighlightedCodeHtml: () => '' }));

/** Synthetic: punctuation, non-ASCII, an empty line, a long wrapped line. */
const SOURCE = [
  'Line one: "quoted", (parens) & symbols — €42.',
  'Grüße, naïve café, 日本語, ✓',
  '',
  `${'a long wrapped line that runs past the screen width '.repeat(6)}end.`,
  'last line',
].join('\n');

let CodeBlock: typeof import('./code-block').CodeBlock;
let HighlightedCode: typeof import('@/components/session/tool/shared/code-card').HighlightedCode;
let TextPreview: typeof import('@/components/files/FilePreviewRenderers').TextPreview;
let tree: ReactTestRenderer | undefined;

beforeAll(async () => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
  ({ CodeBlock } = await import('./code-block'));
  ({ HighlightedCode } = await import('@/components/session/tool/shared/code-card'));
  ({ TextPreview } = await import('@/components/files/FilePreviewRenderers'));
});
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
});

function render(element: React.ReactElement) {
  act(() => {
    tree = create(element);
  });
  if (!tree) throw new Error('Expected the renderer to mount');
  return tree.root;
}

/**
 * Every natively selectable text under `root`: each `RNUITextView` and the text
 * the native view holds, the `text` props of its spans in order. A string that
 * is not a span's `text` is not part of what the user can select.
 */
function selectableTexts(root: ReactTestInstance) {
  return root.findAll((n) => n.type === NativeTextView).map((view) => ({
    selectable: view.props.selectable as unknown,
    text: view
      .findAll((n) => n.type === NativeTextSpan)
      .map((span) => span.props.text as string)
      .join(''),
  }));
}

test('the code block body selects natively and holds the whole source', () => {
  const root = render(<CodeBlock code={SOURCE} language="" isDark={false} />);
  expect(selectableTexts(root)).toEqual([{ selectable: true, text: SOURCE }]);
});

test('the full-screen `text` sheet selects natively, holds the whole source, and Copy still copies all of it', () => {
  const root = render(<CodeBlock code={SOURCE} language="" isDark={false} />);
  const expand = root.find((n) => n.type === Pressable && n.props.accessibilityLabel === 'Open code full screen');
  act(() => (expand.props.onPress as () => void)());

  const sheet = root.find((n) => n.type === Sheet);
  expect(sheet.props.title).toBe('Plain text');
  expect(selectableTexts(sheet)).toEqual([{ selectable: true, text: SOURCE }]);
  expect(sheet.find((n) => n.type === CopyContentButton).props.text).toBe(SOURCE);
});

test('a one-line and an empty block select their exact text', () => {
  expect(selectableTexts(render(<CodeBlock code="x = 1" language="py" isDark />))).toEqual([
    { selectable: true, text: 'x = 1' },
  ]);
  act(() => tree?.unmount());
  expect(selectableTexts(render(<CodeBlock code="" language="" isDark={false} />))).toEqual([
    { selectable: true, text: '' },
  ]);
});

test('the tool code card selects natively and holds the whole source', () => {
  const root = render(<HighlightedCode code={SOURCE} language="text" />);
  expect(selectableTexts(root)).toEqual([{ selectable: true, text: SOURCE }]);
});

test('the plain-text preview (Pasted text, text files) selects natively and holds the whole text', () => {
  const root = render(<TextPreview content={SOURCE} />);
  expect(selectableTexts(root)).toEqual([{ selectable: true, text: SOURCE }]);
});
