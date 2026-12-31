/**
 * KRTX-6207: the transcript stays under the reader's finger. React Native's own
 * `VirtualizedList` (with `patches/@react-native__virtualized-lists@0.88.1.patch`)
 * renders a thread of many screens; the test plays the native side: it lays the
 * rows and spacers out, reports the layouts, and scrolls. A scroll of N points
 * must move the document by N points, whatever mounts or unmounts above.
 */
import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test';
import { plugin } from 'bun';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

Object.assign(globalThis, { __DEV__: false, IS_REACT_ACT_ENVIRONMENT: true });

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) =>
  class extends React.Component<HostProps> {
    render() {
      return React.createElement(name, this.props, this.props.children);
    }
  };
mock.module('react-native', () => ({
  View: host('view'),
  ScrollView: host('scroll-view'),
  RefreshControl: host('refresh-control'),
  StyleSheet: {
    create: (styles: unknown) => styles,
    compose: (a: unknown, b: unknown) => [a, b],
    flatten: (style: unknown) => style,
  },
  Platform: { OS: 'ios' },
  I18nManager: { isRTL: false },
  findNodeHandle: () => null,
}));
mock.module('react-native/react-private-interface', () => ({
  ReactNativeFeatureFlags: new Proxy({}, { get: () => () => false }),
}));
const appRequire = createRequire(import.meta.path);
type Babel = {
  transformSync: (source: string, options: object) => { code?: string | null } | null;
};
const babel: Babel = appRequire('@babel/core');
// The package ships Flow source; Metro strips the types in the app.
plugin({
  name: 'flow',
  setup(build) {
    build.onLoad({ filter: /@react-native\/virtualized-lists\/.*\.js$/ }, ({ path }) => {
      const out = babel.transformSync(readFileSync(path, 'utf8'), {
        filename: path,
        babelrc: false,
        configFile: false,
        presets: [['babel-preset-expo', { reanimated: false, worklets: false }]],
        caller: { name: 'metro', supportsStaticESM: true },
      });
      return { loader: 'js', contents: out?.code ?? '' };
    });
  },
});
const reactNative = createRequire(appRequire.resolve('react-native/package.json'));
const VirtualizedList: React.ComponentType<Record<string, unknown>> = (
  await import(reactNative.resolve('@react-native/virtualized-lists/Lists/VirtualizedList'))
).default;

const VIEWPORT = 800;
/** The line the reader looks at, below the header. */
const READING_LINE = 100;
const TOP_INSET = 60;
const TURN_HEIGHTS = [180, 900, 420, 1500, 260, 700];

type Turn = { id: string };
const turnsOf = (prefix: string, count: number): Turn[] =>
  Array.from({ length: count }, (_, i) => ({ id: `${prefix}${i}` }));

let tree: ReactTestRenderer;
let data: Turn[];
let heights: Map<string, number>;
let gap: number;
let hold: boolean;
let offset: number;
let content: number;
/** Top of every mounted turn, from the last layout pass. */
let tops: Map<string, number>;
let reported: Map<string, string>;

beforeEach(() => {
  jest.useFakeTimers();
  data = turnsOf('turn', 24);
  heights = new Map(data.map(({ id }, i) => [id, TURN_HEIGHTS[i % TURN_HEIGHTS.length]]));
  gap = 0;
  hold = false;
  offset = 0;
  content = 0;
  tops = new Map();
  reported = new Map();
});
afterEach(() => {
  act(() => tree.unmount());
  jest.useRealTimers();
});

const heightOf = (id: string) => heights.get(id) ?? 0;
const scrollView = () => tree.root.find((node) => String(node.type) === 'scroll-view');
/** The list's direct native children: rows and spacers. */
const childViews = (node: ReactTestInstance): ReactTestInstance[] =>
  node.children.flatMap((child) =>
    typeof child === 'string' ? [] : String(child.type) === 'view' ? [child] : childViews(child)
  );

// `SessionPage`'s list window.
const list = () => (
  <VirtualizedList
    data={data}
    getItem={(items: Turn[], index: number) => items[index]}
    getItemCount={(items: Turn[]) => items.length}
    keyExtractor={(turn: Turn) => turn.id}
    renderItem={({ item }: { item: Turn }) => React.createElement('turn', item)}
    initialNumToRender={4}
    maxToRenderPerBatch={5}
    windowSize={7}
    updateCellsBatchingPeriod={32}
    contentContainerStyle={{ gap }}
    maintainVisibleContentPosition={hold ? { minIndexForVisible: 0 } : undefined}
  />
);

/** One native layout pass. False: nothing moved. */
function layOut(): boolean {
  // The native hold: the first turn on screen keeps its place (`maintainVisibleContentPosition`).
  const anchor = hold ? [...tops].find(([id, top]) => top + heightOf(id) > offset) : undefined;
  const events: (() => void)[] = [];
  const scroll = scrollView();
  tops = new Map();
  let y = TOP_INSET;
  for (const view of childViews(scroll)) {
    const [turn] = view.findAll((node) => String(node.type) === 'turn');
    const height = turn ? heightOf(turn.props.id) : view.props.style.height;
    if (turn) {
      const layout = { x: 0, y, width: 390, height };
      tops.set(turn.props.id, y);
      if (reported.get(turn.props.id) !== `${y}:${height}`)
        events.push(() => view.props.onLayout({ nativeEvent: { layout } }));
    }
    y += height + gap;
  }
  reported = new Map([...tops].map(([id, top]) => [id, `${top}:${heightOf(id)}`]));
  if (anchor) offset += (tops.get(anchor[0]) ?? anchor[1]) - anchor[1];
  const resized = content !== y - gap;
  content = y - gap;
  if (!resized && events.length === 0) return false;
  act(() => {
    scroll.props.onLayout({
      nativeEvent: { layout: { x: 0, y: 0, width: 390, height: VIEWPORT } },
    });
    for (const report of events) report();
    scroll.props.onContentSizeChange(390, content);
  });
  return true;
}

/** Until nothing moves. Bounded: a list that keeps moving on its own must fail, not hang. */
function settle() {
  for (let pass = 0; pass < 40; pass++) {
    act(() => {
      jest.advanceTimersByTime(50);
    });
    if (!layOut()) return;
  }
  throw new Error('The list never settles');
}

function scrollBy(distance: number) {
  offset = Math.max(0, Math.min(offset + distance, content - VIEWPORT));
  act(() => {
    scrollView().props.onScroll({
      timeStamp: Date.now(),
      nativeEvent: {
        contentOffset: { x: 0, y: offset },
        contentSize: { width: 390, height: content },
        layoutMeasurement: { width: 390, height: VIEWPORT },
        zoomScale: 1,
      },
    });
  });
  settle();
}

function rerender() {
  act(() => tree.update(list()));
  settle();
}

/** Open the thread at its end, as `SessionPage` does. */
function open() {
  act(() => {
    tree = create(list());
  });
  settle();
  for (let page = 0; page < data.length; page++) scrollBy(content);
}

/** A turn above changes height off screen; the thread, still following, goes back to its end. */
function resize(id: string, height: number) {
  heights.set(id, height);
  settle();
  scrollBy(content);
}

/** Where the reading line is in the whole thread, had every turn been mounted. */
function readingPosition(): number {
  let position = 0;
  for (const { id } of data) {
    const top = tops.get(id);
    const line = offset + READING_LINE;
    if (top !== undefined && top <= line && line < top + heightOf(id) + gap)
      return position + line - top;
    position += heightOf(id) + gap;
  }
  return Number.NaN;
}

/** Swipes up through the thread, with a swipe back down after every second one; returns every move the finger did not make. */
function strayMoves(meanwhile: () => void = () => {}): number[] {
  const stray: number[] = [];
  for (let swipe = 0; swipe < 80 && offset > 700; swipe++) {
    for (const distance of [-300, -300, 200]) {
      meanwhile();
      const from = readingPosition();
      scrollBy(distance);
      const extra = Math.round(readingPosition() - from - distance);
      if (extra !== 0) stray.push(extra);
    }
  }
  return stray;
}

test('a settled thread moves with the finger', () => {
  open();
  expect(strayMoves()).toEqual([]);
});

for (const [change, height] of [
  ['folds', 300],
  ['grows', 1500],
] as const) {
  test(`an early turn that ${change} after the thread opened never makes it jump`, () => {
    open();
    resize('turn1', height);
    expect(strayMoves()).toEqual([]);
  });
}

test('a reply that streams in below does not move the reader', () => {
  open();
  resize('turn1', 300);
  scrollBy(-1200);
  const last = data[data.length - 1].id;
  expect(
    strayMoves(() => {
      heights.set(last, heightOf(last) + 40);
      settle();
    })
  ).toEqual([]);
});

for (const [held, outcome] of [
  [false, 'moves the reader once per turn'],
  [true, 'does not move the reader while the native hold is on'],
] as const) {
  test(`an older turn mounts at another height than the list guessed: that ${outcome}`, () => {
    open();
    for (let swipe = 0; swipe < 80; swipe++) scrollBy(-300);
    expect(offset).toBe(0);
    // The page lands with the hold on; then the reader scrolls up into it.
    hold = true;
    const older = turnsOf('older', 12);
    older.forEach(({ id }, i) => heights.set(id, [200, 1200, 300][i % 3]));
    data = [...older, ...data];
    rerender();
    hold = held;
    rerender();
    expect(strayMoves().length > 0).toBe(!held);
  });
}

test('older turns that join in the same update as a new window leave the reader in place', () => {
  open();
  hold = true;
  rerender();
  for (let swipe = 0; swipe < 12; swipe++) scrollBy(-300);
  const from = readingPosition();
  const older = turnsOf('older', 12);
  older.forEach(({ id }) => heights.set(id, 400));
  data = [...older, ...data];
  act(() => {
    // The list's own timer sets its window while React still holds the new turns.
    tree.update(list());
    jest.advanceTimersByTime(50);
  });
  settle();
  expect(readingPosition() - from).toBe(12 * 400);
});

test('a gap between rows counts in the space of the rows that are not mounted', () => {
  gap = 8;
  open();
  resize('turn1', 300);
  expect(strayMoves()).toEqual([]);
});
