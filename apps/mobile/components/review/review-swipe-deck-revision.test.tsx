import { afterEach, beforeAll, expect, jest, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create } from 'react-test-renderer';
import { readFileSync } from 'node:fs';

// Drive-style Access Plan A6.9: a swipe (or the Merge button) on a change card
// captures the revision of the diff the card shows. The verdict waits 5 s for
// Undo, then sends that revision: a read of the diff inside the window does
// not move it. A capture with no revision sends no key.
// Real: the deck, the verdict rules and labels. The native modules are small
// fakes: an animation ends at once, so a fly-off lands in the same tick.

const source = readFileSync(`${import.meta.dir}/ReviewSwipeDeck.tsx`, 'utf8');
const host = (name: string) => ({ children, ...props }: any) => React.createElement(name, props, children);
const Empty = () => null;
/** Any member, at any depth, called or not: an Easing or a gesture builder. */
const chain: any = new Proxy(function () {}, { get: () => chain, apply: () => chain });

/** The revision of the diff on screen: what `useReviewedAccept` reads at the swipe. */
let revisionOnScreen: number | undefined;
const decided: Array<{ id: string; verdict: string; reviewed: unknown }> = [];

const fakes: Record<string, Record<string, unknown>> = {
  'react-native': { View: host('View'), useWindowDimensions: () => ({ width: 400, height: 800 }) },
  'react-native-gesture-handler': { Gesture: chain, GestureDetector: host('Gesture'), ScrollView: host('Scroll') },
  'react-native-reanimated': {
    default: { View: host('AnimatedView') },
    Easing: chain,
    interpolate: () => 0,
    useAnimatedStyle: () => ({}),
    useReducedMotion: () => false,
    useSharedValue: (value: unknown) => React.useRef({ value }).current,
    withSpring: (value: unknown) => value,
    withTiming: (value: unknown, _config: unknown, done?: (finished: boolean) => void) => {
      done?.(true);
      return value;
    },
  },
  'react-native-worklets': { scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args) },
  nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
  // The key stands in for the string (the risk line under a change card).
  'react-i18next': { useTranslation: () => ({ t: (key: string) => key }) },
  'expo-linear-gradient': { LinearGradient: host('Gradient') },
  '@/components/kortix/liquid-glass': { GlassButtons: host('Glass'), LIQUID_GLASS_AVAILABLE: false },
  '@/components/kortix/surface-context': { SurfaceContext: React.createContext(null) },
  '@/components/kortix/toast-provider': { useToast: () => ({ info() {}, error() {}, success() {} }) },
  '@/components/review/ReviewDetailSheet': { DetailRows: Empty },
  '@/components/review/ReviewItemBody': { ReviewBody: Empty },
  '@/components/review/review-icons': { REVIEW_KIND_ICONS: new Proxy({}, { get: () => Empty }) },
  '@/components/ui/button': { Button: host('Button') },
  '@/components/ui/icon': { Icon: Empty },
  '@/components/ui/text': { Text: host('Text') },
  '@/lib/haptics': { haptics: new Proxy({}, { get: () => () => {} }) },
  '@/lib/projects/hooks': {
    useChangeRequestDiff: () => ({ data: undefined }),
    useChangeRequestMergePreview: () => ({ data: undefined }),
  },
  '@/lib/review/review-detail': { reviewDetailRows: () => [] },
  '@/lib/review/use-review': {
    useReviewedAccept: () => (itemId: string, verdict: string) =>
      itemId.startsWith('cr:') && verdict === 'approve' ? { expectedRevision: revisionOnScreen } : undefined,
  },
  '@/lib/utils/theme': {
    THEME: new Proxy({}, { get: () => new Proxy({}, { get: () => new Proxy({}, { get: () => '#000000' }) }) }),
    withAlpha: (color: string) => color,
  },
};
const real = new Set([
  'react',
  '@kortix/sdk',
  '@/lib/review/review-meta',
  '@/lib/review/review-risk',
  '@/lib/review/review-swipe',
  '@/lib/review/review-v2',
]);
const stubs: Record<string, Record<string, unknown>> = {};
for (const [, def, names, name] of source.matchAll(
  /import\s+(?:type\s+)?(?:(\w+)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*['"]([^'"]+)['"]/gs,
)) {
  if (real.has(name) || name === 'react') continue;
  const values = (stubs[name] ??= { ...fakes[name] });
  if (def && !('default' in values)) values.default = Empty;
  for (const item of (names ?? '').split(',')) {
    const key = item.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0];
    if (key && !(key in values)) values[key] = Empty;
  }
}
for (const [name, values] of Object.entries(stubs)) mock.module(name, () => values);

let ReviewSwipeDeck: typeof import('./ReviewSwipeDeck').ReviewSwipeDeck;
beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  ReviewSwipeDeck = (await import('./ReviewSwipeDeck')).ReviewSwipeDeck;
});

const CHANGE = {
  id: 'cr:42',
  kind: 'change',
  title: 'Scout reads the pricing page',
  summary: '',
  risk: 'low',
  status: 'needs_you',
  source: 'agent',
  agent: 'kortix',
  createdAt: '2026-12-12T08:00:00.000Z',
  sessionId: null,
  detail: { crId: '42', number: 7, riskReasons: [], whatChanged: [], advanced: { headRef: 'held:person', files: [] } },
};

let tree: any;
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  decided.length = 0;
  revisionOnScreen = undefined;
  jest.useRealTimers();
});

function mount(item: Record<string, unknown> = CHANGE, onConfirmMerge: (item: { id: string }) => void = () => {}) {
  act(() => {
    tree = create(
      <ReviewSwipeDeck
        projectId="proj-1"
        items={[item as never]}
        allows={() => true}
        onDecide={(item, verdict, _text, reviewed) => {
          decided.push({ id: item.id, verdict, reviewed });
        }}
        onOpen={() => {}}
        onConfirmMerge={onConfirmMerge}
        onSendBack={() => {}}
        bottomInset={0}
      />,
    );
  });
}

const merge = () =>
  tree.root.findAll((node: any) => node.type === 'Button' && node.props.accessibilityLabel === 'Merge')[0];

test('Merge on a change card sends the revision captured at the press, after the Undo window', () => {
  jest.useFakeTimers();
  revisionOnScreen = 2;
  mount();
  act(() => merge().props.onPress());
  // Inside the 5 s Undo window the diff is read again: revision 3.
  revisionOnScreen = 3;
  act(() => {
    jest.advanceTimersByTime(4_000);
  });
  expect(decided).toEqual([]);
  act(() => {
    jest.advanceTimersByTime(1_500);
  });
  expect(decided).toEqual([{ id: 'cr:42', verdict: 'approve', reviewed: { expectedRevision: 2 } }]);
});

test('leaving the page inside the Undo window sends the captured revision too', () => {
  jest.useFakeTimers();
  revisionOnScreen = 2;
  mount();
  act(() => merge().props.onPress());
  revisionOnScreen = 3;
  act(() => tree.unmount());
  tree = undefined;
  expect(decided).toEqual([{ id: 'cr:42', verdict: 'approve', reviewed: { expectedRevision: 2 } }]);
});

test('a card with no revision on screen (a git change request) sends a capture with none', () => {
  jest.useFakeTimers();
  mount();
  act(() => merge().props.onPress());
  act(() => {
    jest.advanceTimersByTime(5_500);
  });
  expect(decided).toEqual([{ id: 'cr:42', verdict: 'approve', reviewed: { expectedRevision: undefined } }]);
});

test('a high-risk change: Merge and the accessibility "yes" open the Merge confirm; nothing is sent', () => {
  jest.useFakeTimers();
  const confirming: string[] = [];
  mount({ ...CHANGE, risk: 'high' }, (item) => confirming.push(item.id));
  act(() => merge().props.onPress());
  const card = tree.root.findAll((node: any) => node.type === 'View' && typeof node.props.onAccessibilityAction === 'function')[0];
  expect(card.props.accessible).toBe(true);
  expect(String(card.props.accessibilityLabel)).toContain('Scout reads the pricing page');
  act(() => card.props.onAccessibilityAction({ nativeEvent: { actionName: 'yes' } }));
  act(() => {
    jest.advanceTimersByTime(6_000);
  });
  expect(confirming).toEqual(['cr:42', 'cr:42']);
  expect(decided).toEqual([]);
});

test('a change not rated yet asks too; a rated medium change merges on the swipe', () => {
  jest.useFakeTimers();
  const confirming: string[] = [];
  mount({ ...CHANGE, risk: 'medium', detail: { ...CHANGE.detail, riskReasons: undefined } }, (item) => confirming.push(item.id));
  act(() => merge().props.onPress());
  expect(confirming).toEqual(['cr:42']);
  act(() => tree.unmount());
  tree = undefined;
  expect(decided).toEqual([]);
  mount({ ...CHANGE, risk: 'medium' }, (item) => confirming.push(item.id));
  act(() => merge().props.onPress());
  act(() => {
    jest.advanceTimersByTime(6_000);
  });
  expect(confirming).toEqual(['cr:42']);
  expect(decided).toEqual([{ id: 'cr:42', verdict: 'approve', reviewed: { expectedRevision: undefined } }]);
});
