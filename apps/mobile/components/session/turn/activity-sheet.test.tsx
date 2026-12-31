/**
 * The activity sheet sweeps at most one entry title: with parallel running
 * calls only the last running entry may run its `TextShimmer` loop
 * (KRTX-1638). The shimmer stand-in prints the `LoopMotionContext` it renders
 * under; the entries come from a stubbed `activitySheetEntries`.
 *
 * The timeline is dot + text: one dot per step, a hairline between steps
 * (none after the last), a destructive dot and a muted error line for a
 * failed step, the sheet content-sized under its title.
 */
import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

const Box = ({ children }: React.PropsWithChildren) => React.createElement('rn-box', null, children);
const LoopMotion = React.createContext(true);
let entries: Array<Record<string, unknown>> = [];
const RUNNING = [
  { kind: 'tool', key: 'a', title: 'Reading a.ts', running: true, failed: false, openable: false },
  { kind: 'tool', key: 'b', title: 'Read b.ts', running: false, failed: false, openable: false },
  { kind: 'tool', key: 'c', title: 'Reading c.ts', running: true, failed: false, openable: false },
  { kind: 'tool', key: 'd', title: 'Reading d.ts', running: true, failed: false, openable: false },
];
let sheet: Record<string, unknown> = { context: { sessionId: 's-1' }, view: {}, callIds: [] };
const FileSource = React.createContext<{ key: string } | null>(null);
let seenFileSource: { key: string } | null = null;
// The real sheet draws its content in a portal, outside the transcript's providers.
const Modal = (props: React.PropsWithChildren<Record<string, unknown>>) =>
  React.createElement(
    'rn-sheet',
    { title: props.title, dynamic: props.enableDynamicSizing, snapPoints: props.snapPoints },
    <FileSource.Provider value={null}>{props.children}</FileSource.Provider>,
  );
const Shimmer = ({ children }: React.PropsWithChildren) => {
  seenFileSource = React.useContext(FileSource);
  return React.createElement('rn-shimmer', { title: children, loop: React.useContext(LoopMotion) });
};

const Plain = (name: string) => (props: React.PropsWithChildren<{ style?: unknown; selectable?: boolean }>) =>
  React.createElement(name, { style: props.style, selectable: props.selectable }, props.children);
mock.module('react-native', () => ({
  BackHandler: { addEventListener: () => ({ remove() {} }) },
  Platform: { OS: 'android', select: (options: Record<string, unknown>) => options.android ?? options.default },
  Pressable: Box,
  View: Plain('rn-view'),
}));
mock.module('react-native-reanimated', () => ({ default: { View: Box } }));
mock.module('@gorhom/bottom-sheet', () => ({ BottomSheetModal: Box, BottomSheetScrollView: Box }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
mock.module('@kortix/sdk', () => ({ isToolPart: () => true }));
mock.module('@/components/ui/icon', () => ({ Icon: Box }));
mock.module('@/components/ui/text', () => ({ Text: Plain('rn-text') }));
mock.module('@/components/kortix/selectable-markdown', () => ({ SelectableMarkdownText: Box }));
mock.module('@/components/kortix/sheet', () => ({ CopyContentButton: Box, KortixBottomSheetModal: Modal, useContentSheetBottomInset: () => 0 }));
mock.module('@/lib/theme-colors', () => ({ getSheetBg: () => 'white' }));
mock.module('@/components/kortix/sheet-parts', () => ({ SheetScrollView: Box }));
mock.module('@/components/kortix/sheet-push', () => ({ POP_IN: null, PUSH_IN: null, SheetBackButton: Box }));
mock.module('@/components/kortix/text-shimmer', () => ({ TextShimmer: Shimmer, LoopMotionContext: LoopMotion }));
mock.module('@/components/markdown/code-block', () => ({ CodeBlockFullHeightContext: React.createContext(false) }));
mock.module('@/components/markdown/inline-code', () => ({ MarkdownActionsProvider: Box }));
mock.module('@/components/markdown/markdown-text', () => ({ MarkdownText: Plain('rn-text') }));
mock.module('@/lib/session/session-store', () => ({ usePendingPermissions: () => [] }));
mock.module('@/lib/session/activity-sheet', () => ({
  activitySheetEntries: () => entries,
  burstHasPendingPermission: () => false,
  detailCopyText: () => '',
}));
mock.module('@/lib/session/activity-sheet-store', () => ({
  useActivitySheetStore: Object.assign((select: (state: unknown) => unknown) => select({ sheet, close() {} }), {
    getState: () => ({ sheet }),
  }),
}));
mock.module('@/stores/tab-store', () => ({ useTabStore: { subscribe: () => () => {} } }));
mock.module('@/components/session/SessionFileScope', () => ({
  useSessionFileSource: () => React.useContext(FileSource),
  SessionFileSourceProvider: ({ source, children }: React.PropsWithChildren<{ source: { key: string } | null }>) => (
    <FileSource.Provider value={source}>{children}</FileSource.Provider>
  ),
}));
mock.module('@/components/session/tool/tool-part-renderer', () => ({ ToolPartRenderer: Box }));
mock.module('@/components/session/tool/tools/register', () => ({}));
mock.module('@/components/session/tool/shared/styles', () => ({
  FONT_MEDIUM: 'Roobert-Medium',
  TURN_TYPE: { sheetStep: { fontSize: 17, lineHeight: 26 }, sheetStepNote: { fontSize: 15, lineHeight: 22 } },
  useTurnPalette: () => ({ foreground: 'fg', mutedForeground: 'muted', destructive: 'red', border: 'line' }),
}));
mock.module('@/components/session/tool/shared/surface', () => ({
  ToolDetailContext: React.createContext(null),
  ToolDetailFallbackContext: React.createContext(null),
}));
mock.module('@/components/session/tool/shared/detail-fallback', () => ({ ToolDetailFallback: Box }));
mock.module('@/components/session/tool/shared/connector-handoff-context', () => ({ ConnectorHandoffContext: React.createContext(null) }));

let ActivitySheetHost: typeof import('./activity-sheet').ActivitySheetHost;
let tree: ReactTestRenderer | undefined;
beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  ({ ActivitySheetHost } = await import('./activity-sheet'));
});
afterEach(async () => {
  if (tree) await act(async () => tree?.unmount());
  tree = undefined;
});

async function render() {
  await act(async () => {
    tree = create(<ActivitySheetHost sessionId="s-1" />);
  });
  return tree!;
}

/** Views whose flattened style matches every key of `match`. */
function viewsWith(root: ReactTestRenderer, match: Record<string, unknown>) {
  return root.root.findAll(
    (node) =>
      node.type === ('rn-view' as never) &&
      Object.entries(match).every(([key, value]) => (Object.assign({}, ...[node.props.style].flat()) as Record<string, unknown>)[key] === value),
  );
}

test('parallel running calls: only the last running entry sweeps', async () => {
  entries = RUNNING;
  await act(async () => {
    tree = create(<ActivitySheetHost sessionId="s-1" />);
  });
  const shimmers = tree!.root.findAll((node) => node.type === ('rn-shimmer' as never)).map((node) => node.props);
  expect(shimmers).toEqual([
    { title: 'Reading a.ts', loop: false },
    { title: 'Reading c.ts', loop: false },
    { title: 'Reading d.ts', loop: true },
  ]);
});

test('every step is a dot, joined to the next by a hairline; the sheet sizes to its content', async () => {
  entries = [
    { kind: 'tool', key: 'a', title: 'Searched kortix', running: false, failed: false, openable: true },
    { kind: 'text', key: 't', title: 'Now reading the docs.', running: false, failed: false, openable: false },
    { kind: 'tool', key: 'b', title: 'Read a.ts', running: false, failed: false, openable: true },
  ];
  sheet = { context: { sessionId: 's-1' }, view: {}, callIds: [], title: 'Worked for 3s' };
  const root = await render();
  const sheetNode = root.root.findByType('rn-sheet' as never);
  expect(sheetNode.props).toMatchObject({ title: 'Worked for 3s', dynamic: true, snapPoints: undefined });
  expect(viewsWith(root, { width: 8, height: 8, backgroundColor: 'muted' })).toHaveLength(3);
  // Two gaps, two hairlines: none after the last step.
  expect(viewsWith(root, { position: 'absolute', width: 1, backgroundColor: 'line' })).toHaveLength(2);
});

test('a failed step has a destructive dot and its error as a muted second line', async () => {
  entries = [
    { kind: 'tool', key: 'a', title: 'Searched kortix', running: false, failed: true, error: 'Rate limited', openable: true },
  ];
  sheet = { context: { sessionId: 's-1' }, view: {}, callIds: [] };
  const root = await render();
  expect(root.root.findByType('rn-sheet' as never).props.title).toBe('Activity');
  expect(viewsWith(root, { width: 8, height: 8, backgroundColor: 'red' })).toHaveLength(1);
  const textNodes = root.root.findAll((node) => node.type === ('rn-text' as never));
  expect(textNodes.map((node) => node.props.children)).toEqual(['Searched kortix', 'Rate limited']);
  expect(textNodes.every((node) => node.props.selectable === true)).toBe(true);
  expect(textNodes.every((node) => Object.assign({}, ...[node.props.style].flat()).fontFamily === 'Roobert-Medium')).toBe(true);
});

test('a step in the sheet keeps the session file source, so its files open', async () => {
  entries = RUNNING;
  await act(async () => {
    tree = create(
      <FileSource.Provider value={{ key: 'session-files' }}>
        <ActivitySheetHost sessionId="s-1" />
      </FileSource.Provider>,
    );
  });
  expect(seenFileSource).toEqual({ key: 'session-files' });
});

test('a script step shows what it starts with under its title; a failed one shows its error instead', async () => {
  entries = [
    { kind: 'tool', key: 'a', title: 'Ran a Python script', note: 'Add up the prices', running: false, failed: false, openable: true },
    { kind: 'tool', key: 'b', title: 'Ran a Python script', note: 'total = 1', running: false, failed: true, error: 'Exit code 1', openable: true },
  ];
  sheet = { context: { sessionId: 's-1' }, view: {}, callIds: [] };
  const root = await render();
  const words = root.root.findAll((node) => node.type === ('rn-text' as never)).map((node) => node.props.children);
  expect(words).toEqual(['Ran a Python script', 'Add up the prices', 'Ran a Python script', 'Exit code 1']);
});
