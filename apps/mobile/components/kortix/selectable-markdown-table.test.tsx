import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { AstNode } from '../markdown/markdown-table';
import { hasReferenceDefinitionOutsideFences } from '@kortix/shared/markdown-math';

// Renders the real `MarkdownTable` from the library's real AST on the iOS path
// (`UITextView`). Every native module is a host stub. Run with `bun test --isolate`.
const host = (name: string) =>
  function NativeHost({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) {
    return React.createElement(name, props, children);
  };
const none = () => null;
const noop = () => {};
const flatten = (style: unknown): Record<string, unknown> =>
  Array.isArray(style)
    ? Object.assign({}, ...style.map(flatten))
    : ((style ?? {}) as Record<string, unknown>);

let fontScale = 1;
mock.module('react-native', () => ({
  StyleSheet: { flatten, create: (s: unknown) => s, hairlineWidth: 0.5 },
  View: host('view'),
  Text: host('rntext'),
  TextInput: host('text-input'),
  Pressable: host('pressable'),
  LogBox: { ignoreLogs: noop },
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios },
  UIManager: { hasViewManagerConfig: () => true },
  useWindowDimensions: () => ({ width: 400, height: 800, fontScale }),
}));
mock.module('react-native-uitextview', () => ({
  UITextView: host('uitextview'),
}));
mock.module('react-native-gesture-handler', () => ({ ScrollView: host('gh-scroll') }));
mock.module('expo-linear-gradient', () => ({ LinearGradient: host('linear-gradient') }));
mock.module('react-native-reanimated', () => ({
  default: { View: host('animated-view') },
  Easing: { bezier: () => 0 }, useReducedMotion: () => false,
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
mock.module('react-native-markdown-display', () => ({
  default: function MarkdownHost({
    children,
    rules,
    style,
  }: {
    children: string;
    rules: { list_item: (node: unknown, children: unknown[], parent: unknown[], style: unknown) => React.ReactNode };
    style: unknown;
  }) {
    const surface = React.useContext(MarkdownSurfaceContext);
    if (children.startsWith('98. ')) {
      const node = { key: 'row', index: 0, markup: '.', children: [] };
      return rules.list_item(node, [], [{ type: 'ordered_list', attributes: { start: 98 }, children: Array(3) }], style);
    }
    return React.createElement('markdown', { surface, style });
  },
  MarkdownIt: () => ({ use() { return this; } }),
  parser: (_source: string, render: (nodes: unknown[]) => unknown) => render([]),
}));
mock.module('expo-haptics', () => ({}));
mock.module('expo-clipboard', () => ({}));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
mock.module('@/lib/icons', () => ({ CopyIcon: none, CaretRightIcon: none, CheckIcon: none }));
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
mock.module('@/components/markdown/inline-code', () => ({
  InlineCode: host('inline-code'),
  useMarkdownActions: () => ({}),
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
mock.module('@/lib/markdown/markdown-image', () => ({
  groupImageBlocks: (blocks: string[]) =>
    blocks.map((text, index) => ({ kind: 'markdown', index, text })),
  imageSourceKey: String,
}));
mock.module('@/lib/utils/open-link', () => ({
  openLink: async () => {},
  openExternalLink: () => {},
}));

const appRequire = createRequire(import.meta.url);
const libraryRoot = realpathSync(
  join(appRequire.resolve('react-native-markdown-display/package.json'), '..')
);
const MarkdownIt = createRequire(join(libraryRoot, 'package.json'))('markdown-it') as (o: {
  typographer: boolean;
}) => unknown;

type Ast = AstNode;
let parser: (source: string, renderer: (nodes: Ast[]) => unknown, md: unknown) => Ast[];
let MarkdownTable: typeof import('../markdown/markdown-table').MarkdownTable;
let SelectableMarkdownText: typeof import('./selectable-markdown').SelectableMarkdownText;
let MarkdownSurfaceContext: typeof import('../markdown/markdown-table').MarkdownSurfaceContext;
let markdownPalette: typeof import('@/components/markdown/markdown-theme').markdownPalette;
let tree: ReactTestRenderer | undefined;

beforeAll(async () => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  parser = (await import(join(libraryRoot, 'src/lib/parser.js'))).default;
  ({ MarkdownTable, MarkdownSurfaceContext } = await import('../markdown/markdown-table'));
  ({ SelectableMarkdownText } = await import('./selectable-markdown'));
  ({ markdownPalette } = await import('@/components/markdown/markdown-theme'));
});
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  fontScale = 1;
});

let palette: ReturnType<typeof markdownPalette>;

function renderTable(markdown: string, surface?: string) {
  const table = parser(markdown, (nodes) => nodes, MarkdownIt({ typographer: true })).find(
    (n) => n.type === 'table'
  );
  if (!table) throw new Error('no table in AST');
  palette = markdownPalette(false);
  act(() => {
    tree = create(
      <MarkdownSurfaceContext.Provider value={surface}>
        <MarkdownTable node={table} palette={palette} isDark={false} />
      </MarkdownSurfaceContext.Provider>
    );
  });
  if (!tree) throw new Error('table did not mount');
  return tree.root;
}

type Root = ReturnType<typeof renderTable>;
const hosts = (root: Root, id: string) =>
  root.findAll((n) => typeof n.type === 'string' && n.props.testID === id);
const fields = (root: Root) =>
  root.findAll((n) => String(n.type) === 'uitextview' && n.props.accessibilityLabel);
function layout(root: Root, width: number) {
  const frame = hosts(root, 'markdown-table')[0];
  act(() => frame.props.onLayout({ nativeEvent: { layout: { width } } }));
}
function rows(root: Root) {
  return root.findAll((n) => n.type === 'view' && flatten(n.props.style).flexDirection === 'row');
}

const WIDE =
  '| Station | Dish | Target | Activity | Downlink | Band | Round trip |\n|---|---|---|---|---|---|---|\n| North | 12 m | Probe | Tracking a distant probe with a long activity description | 2 Mb/s | X | 12 min |\n| North | 34 m | Moon | | 4 kb/s | Ka | 2 s |';
const COMPACT = '| Area | PR |\n|---|---|\n| Risk-based review | #13410 |\n| Native Liquid Glass | #11736 |';

test('wide tables stay true horizontal-scroll tables with a right-edge fade instead of stacked cards', () => {
  const root = renderTable(WIDE);
  layout(root, 358);
  expect(root.findAll((n) => String(n.type) === 'gh-scroll')).toHaveLength(1);
  expect(root.findAll((n) => String(n.type) === 'linear-gradient')).toHaveLength(1);
  expect(rows(root)).toHaveLength(3);
  const labels = fields(root).map((field) => field.props.accessibilityLabel);
  expect(labels.slice(0, 7)).toEqual(['Station', 'Dish', 'Target', 'Activity', 'Downlink', 'Band', 'Round trip']);
  expect(labels).toContain('Activity: —');
  expect(labels).toContain('Downlink: 2 Mb/s');
});

test('compact tables fit flush to viewport without outer borders, vertical dividers, or scroll, and right-align numeric columns', () => {
  const root = renderTable(COMPACT);
  layout(root, 358);
  expect(root.findAll((n) => String(n.type) === 'gh-scroll')).toHaveLength(0);
  const frameStyle = flatten(hosts(root, 'markdown-table')[0].props.style);
  expect(frameStyle.borderWidth).toBeUndefined();
  expect(frameStyle.backgroundColor).toBeUndefined();

  const grid = rows(root);
  expect(grid).toHaveLength(3);
  // Header row has bottom hairline; last body row omits bottom border.
  expect(flatten(grid[0].props.style).borderBottomWidth).toBe(0.5);
  expect(flatten(grid[1].props.style).borderBottomWidth).toBe(0.5);
  expect(flatten(grid[2].props.style).borderBottomWidth).toBe(0);
  // Zero vertical borders on cells, and column 0 aligns flush left (`marginLeft: 0`).
  const headerCells = grid[0].children.filter((c) => typeof c !== 'string');
  expect(flatten(headerCells[0].props.style).marginLeft).toBe(0);
  expect(flatten(headerCells[0].props.style).borderLeftWidth).toBeUndefined();
  expect(flatten(headerCells[1].props.style).borderLeftWidth).toBeUndefined();

  // Numeric/PR column (#13410, #11736) auto-right-aligns with tabular-nums,
  // while non-numeric cells emit an empty array (never `undefined`, avoiding RN 0.88 processFontVariant(null)).
  const allFields = fields(root);
  const areaCell = allFields[2];
  const prHeader = allFields[1];
  const prCell = allFields[3];
  expect(flatten(areaCell.props.style).fontVariant).toEqual([]);
  expect(flatten(prHeader.props.style).textAlign).toBe('right');
  expect(flatten(prCell.props.style).textAlign).toBe('right');
  expect(flatten(prCell.props.style).fontVariant).toEqual(['tabular-nums']);
});

test('cells preserve inline code, links, emphasis, and unlabeled column fallbacks', () => {
  const root = renderTable(
    '| | Value |\n|---|---|\n| `code` | [link](https://example.com) **bold** |\n| | |'
  );
  layout(root, 358);
  expect(fields(root).map((field) => field.props.accessibilityLabel)).toEqual([
    '1',
    'Value',
    '1: code',
    'Value: link bold',
    '1: —',
    'Value: —',
  ]);
  expect(root.findAll((n) => String(n.type) === 'inline-code')).toHaveLength(1);
  expect(
    root.findAll((n) => String(n.type) === 'uitextview' && n.props.accessibilityRole === 'link')
  ).toHaveLength(1);
});

test('a table with no body keeps its headers readable', () => {
  const root = renderTable('| First | Second |\n|---|---|');
  layout(root, 300);
  expect(fields(root).map((field) => field.props.accessibilityLabel)).toEqual(['First', 'Second']);
});

test('large Dynamic Type switches a compact table to horizontal scroll cleanly without losing columns', () => {
  fontScale = 2.2;
  const root = renderTable('| Company | Role | Period |\n|---|---|---|\n| Kortix | Technical Staff | Jun 2026 |');
  layout(root, 280);
  expect(root.findAll((n) => String(n.type) === 'gh-scroll')).toHaveLength(1);
  expect(rows(root)).toHaveLength(2);
});

test('SelectableMarkdownText hands its surface to the tables inside it, and none by default', () => {
  act(() => {
    tree = create(
      <SelectableMarkdownText isDark={false} surface="hsl(0 0% 7.8%)">
        {'| a |\n|---|\n| b |'}
      </SelectableMarkdownText>
    );
  });
  if (!tree) throw new Error('markdown did not mount');
  const mounted = tree;
  const markdown = () => mounted.root.findAll((n) => String(n.type) === 'markdown')[0];
  expect(markdown().props.surface).toBe('hsl(0 0% 7.8%)');
  expect(markdown().props.style.body).toMatchObject({ fontSize: 17, lineHeight: 26 });
  act(() =>
    mounted.update(
      <SelectableMarkdownText isDark={false}>{'| a |\n|---|\n| b |'}</SelectableMarkdownText>
    )
  );
  expect(markdown().props.surface).toBeUndefined();
});

test('a list that reaches three digits gives its marker room at larger system text sizes', () => {
  fontScale = 2;
  act(() => {
    tree = create(<SelectableMarkdownText isDark>{'98. One\n99. Two\n100. Three'}</SelectableMarkdownText>);
  });
  const { props } = tree!.root.findByType('rntext' as never);
  expect(props.children).toBe('98.');
  expect(props.allowFontScaling).not.toBe(false);
  expect(flatten(props.style)).toMatchObject({ fontSize: 17, lineHeight: 26 });
  expect(Number(flatten(props.style).width)).toBeGreaterThanOrEqual(80);
});

test('a long table draws its first rows, and Show more rows draws the next ones', () => {
  const body = Array.from({ length: 1000 }, (_, i) => `| row ${i} | x |`).join('\n');
  const root = renderTable(`| Name | Value |\n|---|---|\n${body}`);
  const shown = () => rows(root).length - 1;
  expect(shown()).toBe(100);
  const more = () => root.findAll((n) => n.props.testID === 'markdown-table-more');
  expect(more().length).toBeGreaterThan(0);
  act(() => more()[0].props.onPress());
  expect(shown()).toBe(300);
  for (let i = 0; i < 4; i++) act(() => more()[0].props.onPress());
  expect(shown()).toBe(1000);
  expect(more()).toHaveLength(0);
});

test('a short table has no Show more rows', () => {
  const root = renderTable(COMPACT);
  expect(root.findAll((n) => n.props.testID === 'markdown-table-more')).toHaveLength(0);
});
