/**
 * On an iOS binary without the `RNUITextView` native view, `SelectableMarkdownText`
 * renders the legacy selection fallback: a double tap on the text opens the
 * selection sheet (Select Text / Copy All), whose read-only live-markdown input
 * holds the message text. One tap does nothing.
 */
import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { hasReferenceDefinitionOutsideFences } from '@kortix/shared/markdown-math';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => ({ children, ...props }: HostProps) => React.createElement(name, props, children);
const none = () => null;
const noop = () => {};
const flatten = (style: unknown): Record<string, unknown> =>
  Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : ((style ?? {}) as Record<string, unknown>);

const pressables: Array<Record<string, unknown>> = [];
const markdownInputs: Array<Record<string, unknown>> = [];
const presented: number[] = [];
const copied: string[] = [];

mock.module('react-native', () => ({
  StyleSheet: { flatten, create: (s: unknown) => s, absoluteFill: {} },
  View: host('view'),
  Text: host('rntext'),
  TextInput: ({ children, ...props }: HostProps) => {
    markdownInputs.push({ ...props, children });
    return React.createElement('markdown-input', { ...props }, children);
  },
  Pressable: ({ onPress, ...props }: HostProps & { onPress?: unknown }) => {
    pressables.push({ onPress });
    return React.createElement('pressable', props);
  },
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios },
  UIManager: { hasViewManagerConfig: () => false },
  LogBox: { ignoreLogs: noop },
  useWindowDimensions: () => ({ width: 400, height: 800, fontScale: 1 }),
}));
mock.module('react-native-uitextview', () => ({ UITextView: host('uitextview') }));
mock.module('react-native-gesture-handler', () => ({ ScrollView: host('gh-scroll') }));
mock.module('expo-linear-gradient', () => ({ LinearGradient: host('linear-gradient') }));
mock.module('react-native-reanimated', () => ({ default: { View: host('animated-view') }, Easing: { bezier: () => 0 }, useReducedMotion: () => false, Keyframe: class { duration() { return this; } } }));
mock.module('@gorhom/bottom-sheet', () => ({
  BottomSheetModal: none,
  BottomSheetView: host('bottom-sheet-view'),
  TouchableOpacity: host('bs-touchable'),
}));
// The fallback's modal: renders its content, and `present()` is observable.
mock.module('@/components/kortix/sheet', () => ({
  KortixBottomSheetModal: ({ children, ...props }: HostProps & { ref?: unknown }) =>
    React.createElement('sheet-modal', props, children),
}));
mock.module('@/components/kortix/sheet-parts', () => ({
  SheetView: host('sheet-view'),
  SheetScrollView: host('sheet-scroll'),
  SheetTouchableOpacity: host('bs-touchable'),
}));
mock.module('expo-haptics', () => ({ impactAsync: noop, notificationAsync: noop, ImpactFeedbackStyle: { Medium: 'medium' }, NotificationFeedbackType: { Success: 'success' } }));
mock.module('expo-clipboard', () => ({ setStringAsync: async (text: string) => void copied.push(text) }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
mock.module('@/lib/icons', () => ({ CopyIcon: none, CaretRightIcon: none, CheckIcon: none }));
// Any theme token path resolves; this test reads no colour value.
const tokens = (): unknown => new Proxy(() => '#000', { get: (_t, key) => (key === Symbol.toPrimitive ? () => '#000' : tokens()) });
mock.module('@/lib/utils/theme', () => ({ MOTION: { easing: { out: [0, 0, 1, 1] }, duration: { moderate: 200 } }, THEME: tokens(), withAlpha: (c: string) => c }));
mock.module('@/lib/utils/fonts', () => ({ FONT_FAMILY: { regular: 'regular', medium: 'medium', semibold: 'semibold' } }));
mock.module('@/lib/logger', () => ({ log: { error: noop, warn: noop, info: noop } }));
mock.module('@/components/ui/button', () => ({ Button: none }));
mock.module('@/components/ui/icon', () => ({ Icon: none }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@kortix/shared', () => ({
  hasReferenceDefinitionOutsideFences,
  isMathFenceLanguage: () => false,
  isMermaidCode: () => false,
  prepareMarkdownForMath: (s: string) => s,
}));
// The renderer stub runs the real `fence` rule for a block that is one fence.
const FENCE = /^```([^\n]*)\n([\s\S]*?)\n```\s*$/;
mock.module('react-native-markdown-display', () => ({
  default: ({ rules, children }: { rules: { fence: (node: unknown) => React.ReactNode }; children: string }) => {
    const match = FENCE.exec(children);
    if (match) return <>{rules.fence({ key: 'fence', content: `${match[2]}\n`, sourceInfo: match[1] })}</>;
    return React.createElement('markdown', null, children);
  },
  MarkdownIt: () => ({ use() { return this; } }),
  parser: (_source: string, render: (nodes: unknown[]) => unknown) => render([]),
}));
mock.module('@/components/markdown/code-block', () => ({
  CodeBlock: host('code-block'),
  fenceCode: (content: string) => content.replace(/\n$/, ''),
  fenceLanguage: (info: string) => info.trim().split(/\s+/)[0] ?? '',
}));
mock.module('@/components/markdown/inline-code', () => ({ InlineCode: host('inline-code'), useMarkdownActions: () => ({}) }));
mock.module('@/components/markdown/math', () => ({ BlockMath: none, InlineMath: host('inline-math') }));
mock.module('@/components/markdown/mermaid/MermaidBlock', () => ({ MermaidBlock: none }));
// A block that falls back to markdown (Rich answers off), with the markdown a test sets.
let fallbackMarkdown = '[shipped]';
mock.module('@/components/genui/genui-message-block', () => ({
  GenuiMessageBlock: ({ renderMarkdown }: { renderMarkdown: (markdown: string) => React.ReactNode }) =>
    React.createElement('genui-block', null, renderMarkdown(fallbackMarkdown)),
}));
mock.module('@/components/markdown/markdown-image', () => ({
  MarkdownImage: none,
  MarkdownImageGallery: none,
  MarkdownImagesContext: React.createContext(null),
}));
mock.module('@/lib/markdown/markdown-image', () => ({ groupImageBlocks: (blocks: string[]) => blocks.map((text, index) => ({ kind: 'markdown', index, text })), imageSourceKey: String }));
mock.module('@/lib/markdown/safe-link', () => ({ isSafeExternalLink: () => true }));
mock.module('@/lib/utils/open-link', () => ({ openLink: async () => {}, openExternalLink: () => {} }));

let SelectableMarkdownText: typeof import('./selectable-markdown').SelectableMarkdownText;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ SelectableMarkdownText } = await import('./selectable-markdown'));
});

let tree: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  pressables.length = 0;
  markdownInputs.length = 0;
  presented.length = 0;
  copied.length = 0;
  fallbackMarkdown = '[shipped]';
});

const render = (text: string) =>
  act(() => {
    tree = create(<SelectableMarkdownText isDark={false}>{text}</SelectableMarkdownText>);
  });

/** The text Pressable's tap handler (the fallback's only gesture target). */
const tapTarget = (): (() => void) | undefined => pressables[0]?.onPress as (() => void) | undefined;
const texts = (tree: ReactTestRenderer) =>
  ['text', 'rntext']
    .flatMap((type) => tree.root.findAllByType(type as never))
    .map((n: { props: { children?: unknown } }) => String(n.props.children));

describe('the iOS selection fallback (no RNUITextView in the binary)', () => {
  test('one tap does not open the selection sheet', () => {
    render('hello');
    const press = tapTarget();
    expect(press).toBeTruthy();
    act(() => press?.());
    expect(texts(tree!)).not.toContain('Select Text');
  });

  test('a double tap opens the sheet: title, hint, Copy All, and read-only UITextView (TextInput) selection', () => {
    render('hello **world**');
    const press = tapTarget();
    act(() => {
      press?.();
      press?.();
    });
    const labels = texts(tree!);
    expect(labels).toContain('Select Text');
    expect(labels).toContain('Tap and hold text to select');
    expect(labels).toContain('Copy All');
    const modal = tree!.root.findByType('sheet-modal' as never);
    expect(modal.props.enableContentPanningGesture).toBe(false);
    // On iOS without RNUITextView, the sheet uses a read-only multiline TextInput
    // (native UIKit UITextView) for real range drag handles instead of RNText's Copy-only pill.
    expect(markdownInputs).toHaveLength(1);
    const input = markdownInputs[0];
    expect(input.editable).toBe(false);
    expect(input.multiline).toBe(true);
    expect(input.scrollEnabled).toBe(false);
    expect(input.children).toBe('hello **world**');
    expect(input.allowFontScaling).not.toBe(false);
    expect(flatten(input.style)).toMatchObject({ fontSize: 17, lineHeight: 26 });
  });

  test('a second double tap while the sheet is already open leaves it open (no crash)', () => {
    render('hello');
    const press = tapTarget();
    act(() => {
      press?.();
      press?.();
    });
    expect(texts(tree!)).toContain('Select Text');
    // Tap again while the sheet is open: no crash, the sheet stays.
    act(() => {
      press?.();
      press?.();
    });
    expect(texts(tree!)).toContain('Select Text');
    expect(tree!.root.findAllByType('markdown-input' as never)).toHaveLength(1);
  });

  test('a reply with a generative UI block shows and copies its markdown, not OpenUI source', async () => {
    render('Done.\n\n```openui\nroot = Stack([b])\nb = Badge("shipped")\n```');
    const press = tapTarget();
    act(() => {
      press?.();
      press?.();
    });
    const selectableNode = tree!.root.findByType('markdown-input' as never);
    expect(selectableNode.props.children).toBe('Done.\n\n[shipped]');
    const copyAll = tree!.root.findByType('bs-touchable' as never);
    await act(async () => {
      await (copyAll.props.onPress as () => Promise<void>)();
    });
    expect(copied).toEqual(['Done.\n\n[shipped]']);
  });

  test('a block markdown fallback adds no second tap target, and an openui fence inside it stays code', () => {
    fallbackMarkdown = '```openui\nroot = Badge("x")\n```';
    render('Done.\n\n```openui\nroot = Stack([b])\nb = Badge("shipped")\n```');
    const find = (type: string) => tree!.root.findAllByType(type as never);
    expect(find('genui-block')).toHaveLength(1);
    // One Pressable: a double tap anywhere, the block included, opens the whole message.
    expect(find('pressable')).toHaveLength(1);
    expect(find('code-block').map((n: { props: { code?: unknown } }) => n.props.code)).toEqual(['root = Badge("x")']);
  });
});
