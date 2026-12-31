/**
 * KRTX-5413: the rendered transcript ends at the last turn plus the composer
 * clearance. The real `SessionPage` mounts with its imports stubbed; the test
 * plays the native layout pass (row and footer `onLayout`s, the list's
 * viewport, then the content size the rows and footer add up to) and reads
 * the offset the page settles at. Short and long transcripts, busy and idle:
 * no spacer below the newest turn, so a short chat stays at the top and a
 * long one rests with its last answer right above the composer.
 */
import { afterEach, beforeAll, expect, jest, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { mockGraph } from '@/lib/testing/mock-graph';
import { sessionLogThreadWithPrompts, type SessionLogThread, type SessionPrompt, type SessionSentPrompt } from '@kortix/sdk';
import { threadOf } from '@/lib/testing/session-log';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
globalThis.requestAnimationFrame ??= (callback: FrameRequestCallback) => Number(setTimeout(() => callback(0), 0));
globalThis.cancelAnimationFrame ??= (id: number | null | undefined) => clearTimeout(id ?? undefined);

const VIEWPORT = 800;
const BOTTOM_INSET = 34;
const COMPOSER = 64;
// What the floating composer covers: its area, the safe area under it
// (`composerSafeAreaPadding`: the inset less the card's own 12pt) and the
// list's 32pt end gap (the last turn's actions clear the composer).
const CLEARANCE = COMPOSER + (BOTTOM_INSET - 12) + 32;

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host =
  (name: string) =>
  ({ children, ...props }: HostProps) =>
    React.createElement(name, props, children);
const Pass = ({ children }: HostProps) => <>{children}</>;
const noop = () => {};

// The list: rows through `renderItem`, then the footer; the page scrolls it
// through the ref.
const scrolls: number[] = [];
interface ListProps {
  data: { id: string }[];
  renderItem: (info: { item: unknown; index: number }) => React.ReactNode;
  ListFooterComponent?: React.ReactNode;
  ref?: React.Ref<unknown>;
  [prop: string]: unknown;
}
function FlatList({ data, renderItem, ListFooterComponent, ref, ...props }: ListProps) {
  React.useImperativeHandle(ref, () => ({
    scrollToOffset: ({ offset }: { offset: number }) => scrolls.push(offset),
    scrollToEnd: noop,
    scrollToIndex: noop,
  }));
  return React.createElement(
    'flat-list',
    props,
    data.map((item, index) => React.createElement('row', { key: item.id }, renderItem({ item, index }))),
    React.createElement('footer', null, ListFooterComponent),
  );
}

// Shared values are plain boxes; an animated style reads them when the test
// does, as the UI thread would.
const useAnimatedStyle = (fn: () => Record<string, unknown>) =>
  React.useMemo(() => new Proxy({}, { get: (_target, key) => (typeof key === 'string' ? fn()[key] : undefined) }), []);

const EMPTY_PROMPTS: SessionPrompt[] = [];
// One object per status, as the store keeps it between renders.
const BUSY = { type: 'busy' };
const IDLE = { type: 'idle' };
let prompts = EMPTY_PROMPTS;
let sent: SessionSentPrompt[] = [];
let paired: Array<{ client_message_id: string; message_id: string; wire_message_id: string | null }> = [];
let optimistic = false;
const calls: string[] = [];
type LogOptions = { prompts?: { prompts: SessionPrompt[]; sent: SessionSentPrompt[] } };
let logOptions: LogOptions | undefined;
let busy = false;
/** The bound session's `useSession()` answer. Null: the stream's status decides. */
type Runtime = { isBusy: boolean; working: Working; switched?: true; cancel?: () => Promise<{ status: string }> };
type Working = { state: 'working'; pendingDelivery?: true; serverOpenTurnToken: string | null };
let runtime: Runtime | null = null;
/** Overrides the busy/idle status the session store reports. */
let receiptId: string | undefined;
/** The next send's ids: `client_<id>` and `msg_<id>`. */
let sendId = 'test';
let seededPrompt: { id: string; text: string } | undefined;
let beforePromptPost: Promise<void> | null = null;
let stopPending = false;
/** The turn the server says ended last. */
let lastEnded: { message_id: string; end_reason: string } | undefined;
/** Loads the older page. Null: the thread holds every message. */
let loadOlder: (() => Promise<void>) | null = null;
/** Where the reader left each session. */
let savedPlaces: Record<string, { readingPlace: { fromEnd: number; lastTurnId: string } }> = {};
let statusOverride: Record<string, unknown> | null = null;
let thread: unknown = null;
type ComposerProps = { onSend: (text: string, options: { agent?: string; model?: unknown; variant?: string }) => Promise<void>; onAgentChange: (name: string) => void; onCommand?: (command: { name: string }) => unknown; onStop?: () => unknown; onEnqueue?: (text: string, options: { model?: unknown }) => Promise<void> };
let composer: ComposerProps | undefined;
const posted: unknown[] = [];
const picks: string[] = [];
const errors: string[] = [];
let pendingQuestions: unknown[] = [];
let pendingSwitch: Promise<boolean> | null = null;
let resolvedModel: { providerID: string; modelID: string } | null = null;
let resolvedAgent: { name: string } | null = null;
let sessionModels: { providerID: string; modelID: string }[] = [];
// The live stream as `SandboxProvider` hears it, and what the app reports back to the SDK.
let streamSignal: (signal: { type: string }) => void = noop;
let appState: (next: string) => void = noop;
let onlineStatus: (online: boolean) => void = noop;
const hostSignals: string[] = [];
const query = (data?: unknown) => ({ data, refetch: async () => ({ data }), isLoading: false });

const fakes: Record<string, Record<string, unknown>> = {
  'expo-crypto': { randomUUID: () => crypto.randomUUID() },
  '@/lib/haptics': { haptics: { tap: noop } },
  '@/lib/session/wire-message-id': { mintWireMessageId: () => 'msg_test' },
  "@kortix/sdk": { ...await import("@kortix/sdk"), listSessionPrompts: async () => ({ prompts, sent }), notifyHostSignal: (signal: string) => { hostSignals.push(signal); }, createSessionPrompt: async (_project: string, _session: string, input: { overrides?: unknown }) => { if (beforePromptPost) await beforePromptPost; posted.push(input.overrides); return { state: 'queued' }; } },
  '@/components/ui/button': { Button: host('queue-button') },
  '@/components/ui/text': { Text: host('text') },
  '@/components/session/SessionChatInput': { SessionChatInput: ({ inputSlot, ...props }: ComposerProps & { inputSlot?: React.ReactNode }) => { composer = props; return React.createElement('composer', null, inputSlot); } },
  'react-native': {
    View: host('view'),
    ScrollView: host('scroll-view'),
    useWindowDimensions: () => ({ height: VIEWPORT }),
    FlatList,
    Platform: { OS: 'ios' },
    Keyboard: { dismiss: noop },
    Animated: { Value: class {}, timing: () => ({ start: noop }) },
    AppState: {
      currentState: 'active',
      addEventListener: (_type: string, listener: typeof appState) => {
        appState = listener;
        return { remove: noop };
      },
    },
  },
  'react-native-reanimated': {
    default: { View: host('reanimated-view') },
    Easing: { bezier: () => noop },
    useAnimatedStyle,
    useReducedMotion: () => false,
    useSharedValue: (value: unknown) => React.useRef({ value }).current,
    withTiming: (value: unknown) => value,
  },
  'react-native-keyboard-controller': {
    // The pre-fix page subscribed to keyboard motion; kept so this file runs against it.
    KeyboardEvents: { addListener: () => ({ remove: noop }) },
    KeyboardGestureArea: Pass,
    KeyboardController: { isVisible: () => false, dismiss: noop },
    useKeyboardHandler: noop,
    useReanimatedKeyboardAnimation: () => ({ progress: { value: 0 }, height: { value: 0 } }),
  },
  'react-native-safe-area-context': {
    useSafeAreaInsets: () => ({ top: 47, bottom: BOTTOM_INSET, left: 0, right: 0 }),
  },
  nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
  '@/lib/utils/tone': { useTone: () => 'light' },
  '@/lib/network/use-online-status': {
    useOnlineStatus: () => true,
    subscribeOnlineStatus: (listener: typeof onlineStatus) => {
      onlineStatus = listener;
      return noop;
    },
  },
  '@/lib/utils/theme': { THEME: { light: {}, dark: {}, accent: { light: {} } }, MOTION: { duration: { normal: 150, fast: 100 } }, withAlpha: (color: string) => color },
  'expo-router': { useRouter: () => ({}) },
  'react-i18next': { useTranslation: () => ({ t: (key: string) => key }) },
  '@/components/session/SessionRuntime': { useSessionRuntime: () => runtime },
  '@/contexts/SandboxContext': { useSandboxContext: () => ({ sandboxUrl: null }) },
  '@/contexts/AuthContext': { useAuthContext: () => ({}) },
  '@tanstack/react-query': { useQueryClient: () => ({ isFetching: () => 0, refetchQueries: async () => {} }) },
  '@/components/kortix/toast-provider': { useToast: () => ({ error: (message: string) => { errors.push(message); }, info: noop }) },
  '@/lib/session/first-prompt-seed': { seededPromptOf: () => seededPrompt, useThreadWithoutEchoedSeed: (_id: string, value: unknown) => value },
  '@/lib/session/failed-sends': {
    useFailedSends: () => ({}), unsentFailedSends: (stored: unknown) => stored,
    sendIdsFor: () => ({ clientMessageId: `client_${sendId}`, messageId: `msg_${sendId}` }),
    useFailedSendStore: { getState: () => ({ markFailed: (_session: string, id: string) => { calls.push(`failed ${id}`); } }) },
  },
  '@/lib/projects/hooks': {
    useProjectDetail: () => query(),
    useComposerModels: () => ({ providers: [], models: [], modelDefaults: undefined, isLoading: false, refetchModelCount: noop }),
    useSessionParticipants: () => query(),
    useSessionMessageAuthors: () => query(),
  },
  '@/stores/tab-store': { useTabStore: { getState: () => ({ tabStateById: savedPlaces, setTabState: noop, navigateToSession: noop }) } },
  '@/stores/message-queue-store': {
    useMessageQueueStore: { getState: () => ({ hydrate: async () => {}, getSessionMessages: () => [], remove: noop }) },
  },
  '@/lib/session/local-config': {
    useResolvedConfig: () => ({ agent: resolvedAgent, agents: [], model: null, modelKey: resolvedModel, sessionModels, variant: null, variants: [], setAgent: noop, setModel: noop, setVariant: noop }),
  },
  '@/components/session/tool/shared/connector-handoff-context': { ConnectorHandoffContext: React.createContext(null) },
  '@/lib/logger': { log: { log: noop, error: noop } },
  '@/components/markdown/inline-code': { MarkdownActionsProvider: Pass },
  '@/components/session/find-in-chat': { FindScroll: Pass, FindUnit: Pass, FindInChatBar: () => null },
  '@/components/session/FloatingMenuButton': {
    FLOATING_MENU_CLEARANCE: 72,
    FloatingMenuButton: ({ title, children }: React.PropsWithChildren<{ title?: React.ReactNode }>) => <>{title}{children}</>,
  },
  '@/components/session/SessionPanelSheet': {
    SessionPanelSheet: ({ ref, sessionId }: { ref?: React.Ref<unknown>; sessionId: string }) => {
      React.useImperativeHandle(ref, () => ({ open: () => { calls.push(`panel ${sessionId}`); } }));
      return null;
    },
  },
  '@/components/kortix/liquid-glass': { GlassButtons: Pass, LIQUID_GLASS_AVAILABLE: false },
  '@/components/kortix/pressable-surface': { PressableSurface: host('pressable') },
  '@/components/kortix/composer-card': { ComposerCard: host('composer-card') },
  '@/components/session/SessionTurn': { SessionTurn: host('session-turn') },
  '@/components/session/session-busy-indicator': { SessionBusyIndicator: host('busy-row') },
  // A wrapper around the list: the generated empty stub renders nothing, so the transcript needs a pass-through.
  '@/components/session/SessionChangeRequestsProvider': { SessionChangeRequestsProvider: Pass },
  '@/components/session/composer-bottom-fade': { composerSafeAreaPadding: (inset: number) => Math.max(0, inset - 12) },
  '@/lib/review/use-review': { reviewKeys: { pages: () => [] }, useReviewItems: () => query() },
  '@/stores/session-prompt-request-store': {
    useSessionPromptRequestStore: Object.assign((select: (s: unknown) => unknown) => select({ request: null }), { getState: () => ({ take: () => null }) }),
  },
  '@/lib/session/session-store': {
    useSessionStatus: () => statusOverride ?? (busy ? BUSY : IDLE),
    isOptimisticMessage: () => optimistic,
    usePendingQuestions: () => pendingQuestions,
    usePendingPermissions: () => [],
  },
  '@kortix/sdk/react': {
    // The SDK's projection of the inbox the page passes; its re-mint pairing lives in the store.
    useSessionLogThread: (_source: unknown, _thread: unknown, options?: LogOptions) => {
      logOptions = options;
      return options?.prompts ? sessionLogThreadWithPrompts('ses_test', thread as SessionLogThread, options.prompts.prompts, options.prompts.sent) : thread;
    },
    subscribeRuntimeStream: (listener: typeof streamSignal) => {
      streamSignal = listener;
      return noop;
    },
    useSessionLogRecord: () => null,
    useSessionStreamConnected: () => true,
    useSessionLogOlder: () => ({ hasOlder: loadOlder !== null, olderFailed: false, isLoadingOlder: false, loadOlder, trim: noop }),
    useSessionSync: () => ({ hasOlder: loadOlder !== null, isLoadingOlder: false, loadOlder, retryTranscript: noop }),
    useRuntimeSession: () => query(),
    useRuntimeSessions: () => query(),
    useRuntimeConfig: () => query(),
    useRuntimeCommands: () => query(),
    useSessionNeedsYou: () => ({ asks: [] }),
    useSessionAsks: () => query(),
    useAnswerSessionAsk: () => noop,
    useSessionMessages: () => [],
    useSessionTurnOutcome: () => ({ last_ended: lastEnded }),
    useSessionPrompts: () => ({
      prompts, sent, paired, refetch: noop,
      retry: async (id: string) => { calls.push(`retry ${id}`); },
      remove: async (id: string) => { calls.push(`remove ${id}`); return { prompt_id: id, client_message_id: `client_${id}`, message_id: `msg_${id}`, parts: [], overrides: null }; },
    }),
    useSessionAgentSwitch: () => ({ switchAgent: (name: string) => { picks.push(name); }, pendingSwitch: () => pendingSwitch }),
    useSessionWorkingStore: Object.assign((select: (state: { receipts: Record<string, unknown>; aborts: Record<string, unknown> }) => unknown) => select({ receipts: receiptId ? { kses_test: { messageId: receiptId } } : {}, aborts: stopPending ? { kses_test: {} } : {} }), {
      getState: () => ({
        noteSendReceipt: (id: string, receipt: { messageId: string }) => { if (id === 'kses_test') receiptId = receipt.messageId; },
        acceptSendReceipt: noop,
        clearSendReceipt: noop,
      }),
    }),
    // Registered before the graph walk: every name the page imports must be here.
    ...Object.fromEntries(
      ['abortRuntimeSession', 'answerPermission', 'answerQuestion', 'executeRuntimeCommand', 'extractSendErrorMessage', 'promptRuntimeMessage', 'rejectQuestion', 'usePermissionSelfHeal', 'useQuestionSelfHeal', 'useRuntimeConnectionStore'].map((name) => [name, noop]),
    ),
  },
};

// Everything the page imports is stubbed but the scroll rules, the turns and
// the pure transcript helpers they read.
await mockGraph(
  ['components/session/SessionPage.tsx', 'hooks/useRuntimeStream.ts'],
  [
    '@kortix/sdk',
    '@kortix/shared',
    'zustand',
    'lib/session/auto-scroll',
    'lib/session/tail-window',
    'lib/session/reading-place',
    'components/session/use-tail-turns',
    'lib/session/stable-turns',
    'lib/session/turn-meta',
    'lib/session/turn-timestamps',
    'lib/session/turn-body',
    'lib/session/user-message',
    'lib/session/agent-runs',
    'lib/session/turn-row-store',
    'lib/session/turn-stop',
    'lib/session/composer-config',
    'lib/session/composer-model',
    'lib/session/model-picker',
    'lib/session/participants',
    'lib/session/session-change-requests',
    'lib/session/older-history',
    'lib/session/permission-prompt',
    'lib/session/keyboard-inset',
    'lib/session/queue-undo',
    'components/session/QueuePanel',
    'components/session/SessionFileScope',
    // What the page draws around a lost stream.
    'components/session/SandboxHealthPill',
    'components/session/ProjectHeaderActions',
    'components/session/ComposerStatusPill',
    'components/session/SessionThreadTitle',
    'hooks/useSandboxReachability',
    'hooks/useRuntimeStream',
    'lib/session/runtime-stream',
    'lib/session/resume-signal',
    'lib/session/event-cues',
    // The deleted paused status: real wherever it still exists, so this file fails there on what it draws.
    'hooks/useLiveUpdates',
    'lib/session/live-updates',
    'components/session/LiveUpdatesPausedPill',
  ],
  fakes,
);

let SessionPage: typeof import('./SessionPage').SessionPage;
let useRuntimeStream: typeof import('@/hooks/useRuntimeStream').useRuntimeStream;
let tree: ReactTestRenderer | undefined;
beforeAll(async () => {
  ({ SessionPage } = await import('./SessionPage'));
  ({ useRuntimeStream } = await import('@/hooks/useRuntimeStream'));
});
afterEach(async () => {
  if (tree) await act(async () => tree?.unmount());
  tree = undefined;
  scrolls.length = 0;
  prompts = EMPTY_PROMPTS;
  sent = [];
  paired = [];
  optimistic = false;
  calls.length = 0;
  posted.length = 0;
  picks.length = 0;
  errors.length = 0;
  statusOverride = null;
  busy = false;
  receiptId = undefined;
  sendId = 'test';
  seededPrompt = undefined;
  runtime = null;
  stopPending = false;
  lastEnded = undefined;
  loadOlder = null;
  savedPlaces = {};
});

/** `count` exchanges; every user/assistant pair renders as one turn. Busy: the last answer still streams. */
function rowsOf(count: number, streaming: boolean) {
  const rows: unknown[] = [];
  for (let i = 0; i < count; i++) {
    const created = 1_000 + i * 10;
    rows.push({ info: { id: `msg_u${i}`, role: 'user', sessionID: 'ses_test', time: { created } }, parts: [{ id: `p_u${i}`, type: 'text', text: `question ${i}` }] });
    rows.push({
      info: {
        id: `msg_a${i}`,
        role: 'assistant',
        parentID: `msg_u${i}`,
        sessionID: 'ses_test',
        time: streaming && i === count - 1 ? { created: created + 1 } : { created: created + 1, completed: created + 2 },
      },
      parts: [{ id: `p_a${i}`, type: 'text', text: `answer ${i}` }],
    });
  }
  return rows;
}

const numeric = (value: unknown): number => (typeof value === 'number' ? value : 0);
const styleOf = (node: ReactTestInstance): Record<string, unknown> =>
  Array.isArray(node.props.style) ? Object.assign({}, ...node.props.style) : (node.props.style ?? {});
const allOf = (type: string) => tree!.root.findAll((node) => node.type === type);
/** The page's own wrapper View of a row (its gap and, before the fix, its height report): the row's first host node, under `TurnRow`. */
const wrapperOf = (row: ReactTestInstance) => row.findAll((node) => node !== row && typeof node.type === 'string')[0];

/** Play one native layout pass with `turnHeight` per turn; returns the settled geometry. */
async function layOut(turnHeight: number) {
  const root = tree!.root;
  const [list] = allOf('flat-list');
  const rows = allOf('row');
  const [footer] = allOf('footer');
  await act(async () => {
    root.findByProps({ testID: 'session-composer-area' }).props.onLayout({ nativeEvent: { layout: { height: COMPOSER } } });
    list.props.onLayout({ nativeEvent: { layout: { height: VIEWPORT, width: 390, x: 0, y: 0 } } });
    for (const row of rows) {
      wrapperOf(row).props.onLayout?.({ nativeEvent: { layout: { height: turnHeight } } });
    }
    for (const node of footer.findAll((n) => typeof n.props.onLayout === 'function')) {
      node.props.onLayout({ nativeEvent: { layout: { height: numeric(styleOf(node).height) } } });
    }
  });
  // After the spacer's own layout: what the footer now adds up to.
  const rowsHeight = rows.reduce((sum, row) => sum + turnHeight + numeric(styleOf(wrapperOf(row)).marginTop), 0);
  const endPadding = numeric(styleOf(footer.findByProps({ testID: 'session-list-end-padding' })).height);
  const footerHeight = footer.findAll((n) => typeof n.type === 'string').reduce((sum, n) => sum + numeric(styleOf(n).height), 0);
  const top = numeric(list.props.contentContainerStyle.paddingTop);
  const content = top + rowsHeight + footerHeight;
  await act(async () => {
    list.props.onContentSizeChange(390, content);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  const offset = scrolls.at(-1) ?? 0;
  // Viewport space under the newest turn's bottom edge.
  const below = VIEWPORT - (top + rowsHeight - offset);
  return { content, endPadding, footerHeight, offset, below };
}

async function mount(turns: number, isBusy: boolean) {
  busy = isBusy;
  thread = threadOf(rowsOf(turns, isBusy));
  await act(async () => {
    tree = create(<SessionPage sessionId="ses_test" onBack={noop} onOpenDrawer={noop} />);
  });
  const rendered = allOf('session-turn');
  // A long thread opens with its newest turns only.
  expect(rendered).toHaveLength(Math.min(turns, 3));
  // Busy: the newest turn is the working one and carries the status.
  expect(rendered.at(-1)!.props.sessionStatus).toEqual(isBusy ? { type: 'busy' } : undefined);
}

for (const isBusy of [false, true]) {
  const state = isBusy ? 'busy' : 'idle';

  test(`short ${state} transcript: no spacer, the list stays at its top`, async () => {
    await mount(2, isBusy);
    const { footerHeight, endPadding, offset } = await layOut(120);
    expect(endPadding).toBe(CLEARANCE);
    // Only the composer clearance (and a busy row, which is no View height) ends the list.
    expect(footerHeight).toBe(endPadding);
    expect(offset).toBe(0);
  });

  test(`long ${state} transcript: the newest turn rests right above the composer`, async () => {
    await mount(12, isBusy);
    const { footerHeight, endPadding, content, offset, below } = await layOut(150);
    expect(footerHeight).toBe(endPadding);
    expect(offset).toBe(content - VIEWPORT);
    // The blank space under the last answer is the composer clearance, nothing more.
    expect(below).toBe(endPadding);
  });
}

/** A list scroll event at `offset`, as UIKit reports it. */
const scrollEvent = (offset: number, contentHeight: number) => ({
  nativeEvent: {
    contentOffset: { x: 0, y: offset },
    contentSize: { width: 390, height: contentHeight },
    layoutMeasurement: { width: 390, height: VIEWPORT },
  },
});
/** The list's own prop, after the page re-rendered. */
const list = () => allOf('flat-list')[0];
async function rerenderWith(rows: unknown[]) {
  thread = threadOf(rows);
  await act(async () => tree?.update(<SessionPage sessionId="ses_test" onBack={() => {}} onOpenDrawer={noop} />));
}

test('a turn that arrives while the reader drags away from the end leaves them there (KRTX-6207)', async () => {
  await mount(12, false);
  const { content } = await layOut(150);
  const end = content - VIEWPORT;
  // At rest at the end, then a drag up that has not come to rest.
  await act(async () => {
    list().props.onScrollBeginDrag(scrollEvent(end, content));
    list().props.onScrollEndDrag(scrollEvent(end, content));
    list().props.onScrollBeginDrag(scrollEvent(end, content));
    list().props.onScroll(scrollEvent(end - 400, content));
  });
  scrolls.length = 0;
  await rerenderWith(rowsOf(13, false));
  await layOut(150);
  expect(scrolls).toEqual([]);
});

test('a turn that arrives while the reader rests at the end is followed', async () => {
  await mount(12, false);
  const { content } = await layOut(150);
  const end = content - VIEWPORT;
  await act(async () => {
    list().props.onScrollBeginDrag(scrollEvent(end, content));
    list().props.onScrollEndDrag(scrollEvent(end, content));
  });
  scrolls.length = 0;
  await rerenderWith(rowsOf(13, false));
  const after = await layOut(150);
  expect(scrolls).toEqual([after.content - VIEWPORT]);
});

/** "Show earlier messages" in the list's header, or null. */
const olderButton = () => list().props.ListHeaderComponent.props.children;

test('older turns keep the reader in place until the thread follows its end again (KRTX-6207)', async () => {
  loadOlder = async () => {};
  const rows = rowsOf(6, false);
  busy = false;
  thread = threadOf(rows.slice(8));
  await act(async () => {
    tree = create(<SessionPage sessionId="ses_test" onBack={noop} onOpenDrawer={noop} />);
  });
  const { content } = await layOut(500);
  expect(list().props.maintainVisibleContentPosition).toBeUndefined();

  scrolls.length = 0;
  jest.useFakeTimers();
  try {
    // The touch on the button releases follow; the button then loads the page.
    await act(async () => list().props.onTouchStart());
    await act(async () => olderButton().props.onPress());
    await rerenderWith(rows);
    // Most older turns mount only as the reader scrolls up into them, long after the page landed.
    await act(async () => { jest.advanceTimersByTime(60_000); });
  } finally {
    jest.useRealTimers();
  }
  const taller = await layOut(500);
  expect(scrolls).toEqual([]);
  expect(list().props.maintainVisibleContentPosition).toEqual({ minIndexForVisible: 0 });

  const end = taller.content - VIEWPORT;
  expect(end).toBeGreaterThan(content - VIEWPORT);
  await act(async () => {
    list().props.onScrollBeginDrag(scrollEvent(end, taller.content));
    list().props.onScrollEndDrag(scrollEvent(end, taller.content));
  });
  expect(list().props.maintainVisibleContentPosition).toBeUndefined();
});

test('a long thread draws its newest turns first, and older ones join as the reader nears the top', async () => {
  const ids = () => list().findAll((node) => node.type === ('session-turn' as never)).map((node) => node.props.turn.id);
  loadOlder = async () => {};
  await mount(12, false);
  expect(ids()).toEqual(['msg_u9', 'msg_u10', 'msg_u11']);
  // Not the start of the thread yet, so nothing earlier is offered.
  expect(olderButton()).toBeNull();
  // Tall turns: two screens stand above the end, so nothing joins.
  const { content } = await layOut(VIEWPORT * 2);
  expect(ids()).toHaveLength(3);
  jest.useFakeTimers();
  try {
    await act(async () => {
      list().props.onScrollBeginDrag(scrollEvent(content - VIEWPORT, content));
      list().props.onScroll(scrollEvent(200, content));
    });
    expect(ids()).toHaveLength(8);
    expect(list().props.maintainVisibleContentPosition).toEqual({ minIndexForVisible: 0 });
    await act(async () => { jest.advanceTimersByTime(2_500); });
    expect(ids()).toHaveLength(12);
    expect(olderButton()).not.toBeNull();
  } finally {
    jest.useRealTimers();
  }
});

test('a reopened thread stands where the reader left it, and at its end after a newer turn', async () => {
  savedPlaces = { ses_test: { readingPlace: { fromEnd: 900, lastTurnId: 'msg_u11' } } };
  await mount(12, false);
  scrolls.length = 0;
  const { content } = await layOut(VIEWPORT * 2);
  expect(scrolls.at(-1)).toBe(content - VIEWPORT - 900);
  await act(async () => tree?.unmount());

  await mount(13, false);
  scrolls.length = 0;
  const next = await layOut(VIEWPORT * 2);
  expect(scrolls.at(-1)).toBe(next.content - VIEWPORT);
});

test('the hold of one thread does not carry over to the next', async () => {
  loadOlder = async () => {};
  savedPlaces = { ses_next: { readingPlace: { fromEnd: 300, lastTurnId: 'msg_u2' } } };
  await mount(3, false);
  await act(async () => olderButton().props.onPress());
  expect(list().props.maintainVisibleContentPosition).toEqual({ minIndexForVisible: 0 });
  await act(async () => tree?.update(<SessionPage sessionId="ses_next" onBack={noop} onOpenDrawer={noop} />));
  expect(list().props.maintainVisibleContentPosition).toBeUndefined();
});

test('a prompt that is only on its way draws no busy row; the running turn does (KRTX-6061)', async () => {
  const busyRows = async (working: Working) => {
    runtime = { isBusy: true, working };
    busy = true;
    thread = threadOf(rowsOf(1, true));
    await act(async () => {
      tree = create(<SessionPage sessionId="ses_test" onBack={noop} onOpenDrawer={noop} />);
    });
    const rows = allOf('busy-row').length + allOf('session-turn').filter((turn) => turn.props.turn.live && !turn.props.suppressBusyIndicator).length;
    tree!.unmount();
    return rows;
  };
  try {
    expect(await busyRows({ state: 'working', pendingDelivery: true, serverOpenTurnToken: null })).toBe(0);
    expect(await busyRows({ state: 'working', serverOpenTurnToken: 'turn' })).toBe(1);
    // The reply is open on a turn the server holds: it works, although its acceptance never arrived.
    expect(await busyRows({ state: 'working', pendingDelivery: true, serverOpenTurnToken: 'turn' })).toBe(1);
  } finally {
    runtime = null;
    tree = undefined;
  }
});

test('a status change reaches the working turn without a new renderItem', async () => {
  await mount(3, true);
  const [list] = allOf('flat-list');
  const renderItem = list.props.renderItem;
  statusOverride = { type: 'retry', attempt: 1, message: 'rate limited', next: 0 };
  // A new `onBack` gets past the page's memo, as a store update re-renders it in the app.
  await act(async () => {
    tree!.update(<SessionPage sessionId="ses_test" onBack={() => {}} onOpenDrawer={noop} />);
  });
  // A new renderItem would re-render every mounted cell.
  expect(allOf('flat-list')[0].props.renderItem).toBe(renderItem);
  const turns = allOf('session-turn');
  expect(turns.at(-1)!.props.sessionStatus).toEqual(statusOverride);
  expect(turns.slice(0, -1).map((turn) => turn.props.sessionStatus)).toEqual([undefined, undefined]);
});

/** Every text the page draws outside the turns and the composer. */
const drawnText = () => allOf('text').map((node) => node.children.filter((child) => typeof child === 'string').join(''));

test('a lost stream shows nothing: the page looks the same connected, reconnecting and parked, and the app still asks the SDK to reconnect (KRTX-5997)', async () => {
  jest.useFakeTimers();
  try {
    busy = false;
    thread = threadOf(rowsOf(1, false));
    function Mounted() {
      useRuntimeStream();
      return <SessionPage sessionId="ses_test" onBack={noop} onOpenDrawer={noop} />;
    }
    await act(async () => { tree = create(<Mounted />); });
    const after = async (type: string, ms: number) => {
      await act(async () => { streamSignal({ type }); });
      await act(async () => { jest.advanceTimersByTime(ms); });
      return { text: drawnText(), cards: allOf('composer-card').length };
    };
    await after('connecting', 0);
    const connected = await after('open', 0);
    expect(connected.cards).toBe(0);
    expect(connected.text.length).toBeGreaterThan(0);
    expect(await after('lost', 10 * 60_000)).toEqual(connected);
    expect(await after('parked', 10 * 60_000)).toEqual(connected);

    // Recovery stays implicit: the network back, and the app back after a while in the background.
    hostSignals.length = 0;
    onlineStatus(true);
    appState('background');
    jest.advanceTimersByTime(60_000);
    appState('active');
    expect(hostSignals).toEqual(['online', 'visible', 'retry']);
    expect(await after('open', 0)).toEqual(connected);
  } finally {
    jest.useRealTimers();
  }
});

const queued = (id: string, extra: Partial<SessionPrompt> = {}): SessionPrompt => ({
  prompt_id: id, client_message_id: `client_${id}`, message_id: `msg_${id}`,
  state: 'waiting', reason: 'turn_active', text: 'question 0', attempts: 0, last_error: null,
  created_at: '', available_at: '', ...extra,
});
/** The user's bubble for `msg_u0` alone, as the device paints it on Enter. */
const bubbleOnly = () => rowsOf(1, false).slice(0, 1);

/** Renders the page; returns the collapsed queue header's label, one per queue panel. */
async function renderQueue(rows: unknown[]) {
  thread = threadOf(rows);
  const page = <SessionPage onBack={() => {}} sessionId="ses_test" projectId="project_test" projectSessionId="kses_test" />;
  await act(async () => { if (tree) tree.update(page); else tree = create(page); });
  return tree?.root.findAll((node) => typeof node.type === 'string' && String(node.type) === 'queue-button' && node.props.accessibilityState?.expanded === false)
    .map((node) => node.props.accessibilityLabel);
}

const startingLabels = () => allOf('session-turn').map((turn) => turn.props.startingLabel).filter(Boolean);
const paintedSend = { info: { id: 'msg_test', role: 'user', sessionID: 'ses_test', time: { created: 1_100 } }, parts: [{ id: 'p_send', type: 'text', text: 'next prompt' }] };

test('a native warm send acknowledges its own bubble but not a held, answered, or stopped turn', async () => {
  const send = async () => { await composer?.onSend('next prompt', {}); };
  try {
    busy = false;
    await renderQueue(bubbleOnly());
    expect(startingLabels()).toEqual([]);
    await act(send);
    runtime = { isBusy: true, working: { state: 'working', pendingDelivery: true, serverOpenTurnToken: null } };
    await renderQueue([paintedSend]);
    expect(startingLabels()).toEqual(['bots.chat.starting']);
    await renderQueue([paintedSend, {
      info: { id: 'msg_answer', role: 'assistant', parentID: 'msg_test', sessionID: 'ses_test', time: { created: 1_101, completed: 1_102 } },
      parts: [{ id: 'p_answer', type: 'text', text: 'Done' }],
    }]);
    expect(startingLabels()).toEqual([]);
    prompts = [queued('test', { reason: 'held' })];
    await renderQueue([paintedSend]);
    expect(startingLabels()).toEqual([]);
    prompts = EMPTY_PROMPTS;
    stopPending = true;
    await renderQueue([paintedSend]);
    expect(startingLabels()).toEqual([]);
  } finally {
    runtime = null;
    receiptId = undefined;
    stopPending = false;
  }
});

test('an old failed prompt in the inbox does not hold back Starting for an idle send', async () => {
  prompts = [queued('old', { state: 'failed' })];
  await renderQueue([]);
  await act(async () => { await composer?.onSend('next prompt', {}); });
  runtime = { isBusy: true, working: { state: 'working', pendingDelivery: true, serverOpenTurnToken: null } };
  await renderQueue([paintedSend]);
  expect(startingLabels()).toEqual(['bots.chat.starting']);
});

const followUpSend = { info: { id: 'msg_next', role: 'user', sessionID: 'ses_test', time: { created: 1_200 } }, parts: [{ id: 'p_next', type: 'text', text: 'follow-up' }] };
const replyTo = (parentID: string) => ({
  info: { id: `${parentID}_reply`, role: 'assistant', parentID, sessionID: 'ses_test', time: { created: 1_300 } },
  parts: [{ id: `${parentID}_text`, type: 'text', text: 'Working on it' }],
});
/** The turns that show Starting, by the prompt each answers. */
const startingTurns = () => allOf('session-turn').filter((turn) => turn.props.startingLabel).map((turn) => turn.props.turn.id);

for (const first of ['idle send', 'accepted first send'] as const) {
  test(`a follow-up queued behind a starting ${first} leaves Starting on the first prompt only`, async () => {
    busy = false;
    if (first === 'accepted first send') seededPrompt = { id: 'msg_test', text: 'next prompt' };
    await renderQueue(first === 'idle send' ? [] : [paintedSend]);
    if (first === 'idle send') await act(async () => { await composer?.onSend('next prompt', {}); });
    busy = true;
    runtime = {
      isBusy: true, working: { state: 'working', pendingDelivery: true, serverOpenTurnToken: null },
      switched: true, cancel: async () => ({ status: 'aborted' }),
    };
    await renderQueue([paintedSend]);
    expect(startingTurns()).toEqual(['msg_test']);
    // Handed to the runtime, but its turn is not open yet: still getting ready.
    prompts = [queued('test', { state: 'delivering', reason: 'forwarded' })];
    await renderQueue([paintedSend]);
    expect(startingTurns()).toEqual(['msg_test']);

    prompts = EMPTY_PROMPTS;
    sendId = 'next';
    await act(async () => { await composer?.onSend('follow-up', {}); });
    prompts = [queued('next')];
    await renderQueue([paintedSend, followUpSend]);
    expect(receiptId).toBe('msg_next');
    expect(startingTurns()).toEqual(['msg_test']);

    // A reply under the follow-up means it joined the run: nothing starts any more.
    await renderQueue([paintedSend, followUpSend, replyTo('msg_next')]);
    expect(startingTurns()).toEqual([]);
    await renderQueue([paintedSend, followUpSend]);
    expect(startingTurns()).toEqual(['msg_test']);

    // Stop ends it for good, also after the next send releases the stop.
    await act(async () => { await composer?.onStop?.(); });
    expect(startingTurns()).toEqual([]);
  });
}

for (const first of ['idle send', 'accepted first send'] as const) {
  // Right after a send its own receipt still reads working, so only the server's word says the turn ended.
  test.each(['goes idle', 'still reads working', 'parks the prompt first'])(`a starting ${first} stopped on another device does not show Starting again: the session %s`, async (then) => {
    if (first === 'accepted first send') seededPrompt = { id: 'msg_test', text: 'next prompt' };
    await renderQueue(first === 'idle send' ? [] : [paintedSend]);
    if (first === 'idle send') await act(async () => { await composer?.onSend('next prompt', {}); });
    const works: Runtime = { isBusy: true, working: { state: 'working', pendingDelivery: true, serverOpenTurnToken: null } };
    runtime = works;
    await renderQueue([paintedSend]);
    expect(startingTurns()).toEqual(['msg_test']);
    if (then === 'goes idle') runtime = { ...works, isBusy: false };
    else if (then === 'still reads working') lastEnded = { message_id: 'msg_test', end_reason: 'completed' };
    prompts = [queued(then === 'parks the prompt first' ? 'test' : 'next', { state: 'waiting', reason: 'held' })];
    await renderQueue([paintedSend]);
    expect(startingTurns()).toEqual([]);
    // The follow-up is released: the session works again, on that prompt.
    lastEnded = undefined;
    runtime = works;
    prompts = [queued('next')];
    await renderQueue([paintedSend, followUpSend]);
    expect(startingTurns()).toEqual([]);
  });

  // A delivery that never ran ends its turn too, and the server sends the same prompt again. A reading can also miss work during a slow boot.
  test.each(['its delivery ends without a run', 'one reading says idle', 'a Retry of its failed row'])(`a starting ${first} that still waits in the inbox keeps Starting after %s`, async (gap) => {
    if (first === 'accepted first send') seededPrompt = { id: 'msg_test', text: 'next prompt' };
    await renderQueue(first === 'idle send' ? [] : [paintedSend]);
    if (first === 'idle send') await act(async () => { await composer?.onSend('next prompt', {}); });
    const works: Runtime = { isBusy: true, working: { state: 'working', pendingDelivery: true, serverOpenTurnToken: null } };
    runtime = works;
    prompts = [queued('test', { state: 'delivering', reason: 'forwarded' })];
    await renderQueue([paintedSend]);
    expect(startingTurns()).toEqual(['msg_test']);
    // The end of the turn can arrive before the prompt is back in the inbox.
    if (gap !== 'its delivery ends without a run') {
      runtime = { ...works, isBusy: false };
      if (gap === 'a Retry of its failed row') prompts = [queued('test', { state: 'failed' })];
    } else {
      prompts = EMPTY_PROMPTS;
      lastEnded = { message_id: 'msg_test', end_reason: 'abandoned' };
    }
    await renderQueue([paintedSend]);
    prompts = [queued('test', { state: 'delivering' })];
    runtime = works;
    await renderQueue([paintedSend]);
    expect(startingTurns()).toEqual(['msg_test']);
  });
}

test('an accepted first send that was stopped before the thread mounts does not show Starting with the next turn', async () => {
  seededPrompt = { id: 'msg_test', text: 'next prompt' };
  lastEnded = { message_id: 'msg_test', end_reason: 'completed' };
  runtime = { isBusy: false, working: { state: 'working', serverOpenTurnToken: null } };
  await renderQueue([paintedSend]);
  expect(startingTurns()).toEqual([]);
  runtime = { ...runtime, isBusy: true };
  prompts = [queued('next')];
  await renderQueue([paintedSend, followUpSend]);
  expect(startingTurns()).toEqual([]);
});

test('Starting follows a prompt the server places under a new id, also after its row is gone', async () => {
  await renderQueue([]);
  await act(async () => { await composer?.onSend('next prompt', {}); });
  busy = true;
  runtime = { isBusy: true, working: { state: 'working', pendingDelivery: true, serverOpenTurnToken: null } };
  const placed = { ...paintedSend, info: { ...paintedSend.info, id: 'msg_placed' } };
  prompts = [queued('placed', { wire_message_id: 'msg_test', state: 'delivering', reason: 'forwarded' })];
  await renderQueue([placed]);
  expect(startingTurns()).toEqual(['msg_placed']);
  prompts = EMPTY_PROMPTS;
  sent = [{ message_id: 'msg_placed', wire_message_id: 'msg_test', prompt_id: null, text: 'next prompt', attachments: [], author_user_id: null, created_at: '' }];
  await renderQueue([placed]);
  expect(startingTurns()).toEqual(['msg_placed']);
  sent = [];
  paired = [{ client_message_id: 'client_test', message_id: 'msg_placed', wire_message_id: 'msg_test' }];
  await renderQueue([placed]);
  expect(startingTurns()).toEqual(['msg_placed']);
});

test('an accepted first send shows Starting while the runtime is still being bound', async () => {
  seededPrompt = { id: 'msg_test', text: 'next prompt' };
  busy = true;
  await renderQueue([paintedSend]);
  expect(startingTurns()).toEqual(['msg_test']);
});

test('a failed native send stops claiming Starting while its follow-up waits', async () => {
  const post = Promise.withResolvers<void>();
  beforePromptPost = post.promise;
  try {
    await renderQueue([]);
    let sending: Promise<void> | undefined;
    await act(async () => { sending = composer?.onSend('next prompt', {}); });
    busy = true;
    runtime = { isBusy: true, working: { state: 'working', pendingDelivery: true, serverOpenTurnToken: null } };
    await renderQueue([paintedSend]);
    expect(startingTurns()).toEqual(['msg_test']);
    beforePromptPost = null;
    sendId = 'next';
    await act(async () => { await composer?.onSend('follow-up', {}); });
    await act(async () => { post.reject(new Error('synthetic refusal')); await sending; });
    await renderQueue([paintedSend, followUpSend]);
    expect(startingTurns()).toEqual([]);
  } finally {
    beforePromptPost = null;
  }
});

test('an in-flight native follow-up behind an open reply never shows Starting while the POST is held', async () => {
  runtime = { isBusy: true, working: { state: 'working', serverOpenTurnToken: 'open-turn' } };
  const replyOpen = rowsOf(1, true);
  const post = Promise.withResolvers<void>();
  beforePromptPost = post.promise;
  let sending: Promise<void> | undefined;
  try {
    await renderQueue(replyOpen);
    await act(async () => { sending = composer?.onSend('next prompt', {}); });
    await renderQueue([...replyOpen, paintedSend]);
    expect(receiptId).toBe('msg_test');
    expect(startingLabels()).toEqual([]);
  } finally {
    post.resolve();
    await act(async () => { await sending; });
    runtime = null;
    beforePromptPost = null;
    receiptId = undefined;
  }
});

test('transcript first: an echoed row leaves the queue without hiding identical text from another send', async () => {
  prompts = [queued('old', { wire_message_id: 'msg_u0' })];
  expect(await renderQueue([])).toHaveLength(1);
  expect(await renderQueue(rowsOf(1, false))).toEqual([]);
  prompts = [...prompts, queued('different')];
  expect(await renderQueue(rowsOf(1, false))).toEqual([expect.stringMatching(/^1 queued\. question 0$/)]);
});

test('inbox first: a delayed log echo and stale reconnect snapshot cannot resurrect a sent row', async () => {
  const row = queued('u0');
  prompts = [row];
  expect(await renderQueue([])).toHaveLength(1);
  prompts = EMPTY_PROMPTS;
  sent = [{ prompt_id: row.prompt_id, message_id: row.message_id, text: row.text, attachments: [], author_user_id: null, created_at: '' }];
  expect(await renderQueue([])).toEqual([]);
  expect(allOf('session-turn')).toHaveLength(1);
  prompts = [row];
  expect(await renderQueue([])).toEqual([]);
  expect(await renderQueue(rowsOf(1, false))).toEqual([]);
  expect(allOf('session-turn')).toHaveLength(1);
});

test('a waiting row keeps its own bubble in the queue until it goes out, then shows once in the transcript', async () => {
  optimistic = true;
  prompts = [queued('u0', { wire_message_id: 'msg_u0' })];
  expect(await renderQueue(bubbleOnly())).toHaveLength(1);
  expect(allOf('session-turn')).toHaveLength(0);
  prompts = [queued('u0', { wire_message_id: 'msg_u0', state: 'delivering', reason: null })];
  expect(await renderQueue(bubbleOnly())).toEqual([]);
  expect(allOf('session-turn')).toHaveLength(1);
});

test('a row with nothing ahead of it is the next turn, not a queue row', async () => {
  prompts = [queued('next', { state: 'queued', reason: null })];
  expect(await renderQueue([])).toEqual([]);
  expect(allOf('session-turn')).toHaveLength(1);
});

test('an optimistic bubble does not claim delivery, but its real echo does', async () => {
  prompts = [queued('u0', { state: 'failed', reason: null })];
  optimistic = true;
  expect(await renderQueue(rowsOf(1, false))).toEqual([expect.stringMatching(/not sent/i)]);
  optimistic = false;
  expect(await renderQueue(rowsOf(1, false))).toEqual([]);
});

test('a failed send stays actionable when a different message with the same text arrives', async () => {
  prompts = [queued('failed', { state: 'failed', reason: null })];
  expect(await renderQueue(rowsOf(1, false))).toEqual([expect.stringMatching(/not sent/i)]);
});

test('Send now and Remove act on the row they belong to', async () => {
  prompts = [queued('a'), queued('b', { text: 'question 1' })];
  expect(await renderQueue([])).toEqual(['2 queued. question 0']);
  const press = (label: string) => act(async () => {
    tree!.root.find((node) => String(node.type) === 'queue-button' && node.props.accessibilityLabel === label).props.onPress();
  });
  await press('2 queued. question 0');
  await press('Send now: question 1');
  await press('Remove from queue: question 0');
  expect(calls).toEqual(['retry b', 'remove a']);
});

test('a re-minted delivery hands both of its ids to the SDK, which pairs the echo with the bubble', async () => {
  optimistic = true;
  sent = [{ prompt_id: 'p', message_id: 'msg_wire', wire_message_id: 'msg_u0', text: 'question 0', attachments: [], author_user_id: null, created_at: '' }];
  expect(await renderQueue(bubbleOnly())).toEqual([]);
  // `useSessionLogThread` registers wire -> message_id from these rows (use-session-log.test.ts, "prompts option").
  expect(logOptions?.prompts).toEqual({ prompts, sent });
});

test('a queue row naming a real message id never hides that message', async () => {
  // Any member can pick a prompt's ids; this row names the assistant reply.
  prompts = [queued('x', { message_id: 'msg_a0' })];
  expect(await renderQueue(rowsOf(1, false))).toEqual([]);
  const [turn] = allOf('session-turn');
  expect(turn.props.turn.assistant.map((message: { message_id: string }) => message.message_id)).toEqual(['msg_a0']);
});

test("a message sent right after an agent pick waits for the switch: it carries the picked agent's model, and a refusal sends nothing (KRTX-5912)", async () => {
  busy = false;
  thread = threadOf(rowsOf(1, false));
  const page = () => <SessionPage sessionId="ses_test" projectId="project" projectSessionId="project-session" onBack={() => {}} onOpenDrawer={noop} />;
  resolvedModel = { providerID: 'kortix', modelID: 'model-a' };
  await act(async () => { tree = create(page()); });
  const settled = async () => { await new Promise((resolve) => setTimeout(resolve, 5)); };

  const pick = Promise.withResolvers<boolean>();
  pendingSwitch = pick.promise;
  await act(async () => {
    composer?.onAgentChange('reviewer');
    void composer?.onSend('for the picked agent', { model: resolvedModel });
    await settled();
  });
  expect(picks).toEqual(['reviewer']);
  expect(posted).toEqual([]);
  resolvedModel = { providerID: 'kortix', modelID: 'model-b' };
  await act(async () => { tree?.update(page()); });
  await act(async () => { pick.resolve(true); await settled(); });
  expect(posted).toEqual([{ agent: null, model: { providerID: 'kortix', modelID: 'model-b' }, variant: null }]);

  // A pick that settled after Send (its uploads ran): the message carries the picked agent's model too.
  pendingSwitch = null;
  resolvedAgent = { name: 'reviewer' };
  await act(async () => { tree?.update(page()); });
  await act(async () => { void composer?.onSend('sent before the pick', { agent: 'generic', model: { providerID: 'kortix', modelID: 'model-a' } }); await settled(); });
  expect(posted.at(-1)).toEqual({ agent: null, model: { providerID: 'kortix', modelID: 'model-b' }, variant: null });
  resolvedAgent = null;

  pendingSwitch = Promise.resolve(false);
  await act(async () => { void composer?.onSend('not for the old agent', { model: resolvedModel }); await settled(); });
  expect(posted).toHaveLength(2);
  // Kept in the thread as "Not sent · Try again".
  expect(calls).toEqual(['failed msg_test']);
  // Into a running turn: the composer keeps the draft, and the refusal's own toast is the only one.
  let refusal = '';
  await act(async () => { await composer?.onEnqueue?.('not for the old agent either', { model: resolvedModel }).catch((error: Error) => { refusal = error.message; }); });
  expect(refusal).toContain('switch was refused');
  expect(errors).toEqual([]);
  // A clarification of an open question has no draft to go back to: it stays in the thread as "Not sent · Try again".
  calls.length = 0;
  pendingQuestions = [{ id: 'question_test', sessionID: 'ses_test', questions: [{ question: 'Which one?', header: 'Pick', options: [] }] }];
  await act(async () => { tree?.update(page()); });
  await act(async () => { void composer?.onSend('what do you mean?', { model: resolvedModel }); await settled(); });
  expect(calls).toEqual(['failed msg_test']);
  expect(posted).toHaveLength(2);
  pendingQuestions = [];
  await act(async () => { tree?.update(page()); });
  // A `/` command stays in the composer while a pick switches the session.
  expect(composer?.onCommand?.({ name: 'review' })).toBe(false);

  // The person opens another thread while the switch runs: its model is never sent to this session.
  const moved = Promise.withResolvers<boolean>();
  pendingSwitch = moved.promise;
  await act(async () => { void composer?.onSend('still for this session', { model: resolvedModel }); await settled(); });
  resolvedModel = { providerID: 'kortix', modelID: 'model-of-the-other-thread' };
  await act(async () => { tree?.update(<SessionPage sessionId="ses_other" projectId="project" projectSessionId="other-session" onBack={noop} onOpenDrawer={noop} />); });
  await act(async () => { moved.resolve(true); await settled(); });
  expect(posted.at(-1)).toEqual({ agent: null, model: null, variant: null });
  tree = undefined;
  pendingSwitch = null;
  resolvedModel = null;
});

test("a message whose thread is left before it is posted names no default of an agent the session left, and keeps every other model (KRTX-5912)", async () => {
  busy = false;
  thread = threadOf(rowsOf(1, false));
  const chosen = { providerID: 'kortix', modelID: 'model-c' };
  const options = { agent: 'generic', model: chosen, variant: 'high' };
  const none = { agent: null, model: null, variant: null };
  const kept = { agent: null, model: chosen, variant: 'high' };
  resolvedAgent = { name: 'generic' };
  const settled = async () => { await new Promise((resolve) => setTimeout(resolve, 5)); };
  /** Send on a new page and leave it: before the switch settles, or before the upload ends. */
  // A new `onBack` renders the memoized page again.
  const page = () => <SessionPage sessionId="ses_test" projectId="project" projectSessionId="project-session" onBack={() => {}} onOpenDrawer={noop} />;
  const sendAndLeave = async (waitsFor: 'switch' | 'upload', ...pick: string[]) => {
    posted.length = 0;
    const switching = Promise.withResolvers<boolean>();
    pendingSwitch = pick.length ? switching.promise : null;
    await act(async () => { tree = create(page()); });
    const send = composer?.onSend;
    // The first of two quick picks hears of the switch last.
    for (const [i, name] of pick.entries()) {
      if (i < pick.length - 1) pendingSwitch = switching.promise.then(async (ran) => { await settled(); return ran; });
      composer?.onAgentChange(name);
      pendingSwitch = switching.promise;
    }
    if (waitsFor === 'switch') void send?.('sent before leaving', options);
    await act(async () => { tree?.unmount(); });
    switching.resolve(true);
    await settled();
    await settled();
    if (waitsFor === 'upload') { pendingSwitch = null; await send?.('with a file', options); }
    return posted;
  };
  expect(await sendAndLeave('switch', 'reviewer')).toEqual([none]);
  expect(await sendAndLeave('upload', 'reviewer')).toEqual([none]);
  // No switch: nothing to drop.
  expect(await sendAndLeave('upload')).toEqual([kept]);
  expect(await sendAndLeave('upload', 'reviewer', 'generic')).toEqual([kept]);
  // Another client switched the session back after a pick here.
  posted.length = 0;
  pendingSwitch = Promise.resolve(true);
  await act(async () => { tree = create(page()); });
  await act(async () => { composer?.onAgentChange('reviewer'); await settled(); });
  resolvedAgent = { name: 'reviewer' };
  await act(async () => { tree?.update(page()); });
  resolvedAgent = { name: 'generic' };
  await act(async () => { tree?.update(page()); });
  const send = composer?.onSend;
  await act(async () => { tree?.unmount(); });
  pendingSwitch = null;
  await send?.('with a file', options);
  expect(posted).toEqual([kept]);
  // The session's own model (picked for it, or the one it runs on) stays across a switch.
  sessionModels = [{ ...chosen }];
  expect(await sendAndLeave('switch', 'reviewer')).toEqual([kept]);
  sessionModels = [];
  tree = undefined;
  pendingSwitch = null;
  resolvedAgent = null;
});

test('the thread header has a panel button that opens the previews and files of the thread on screen (KRTX-6249)', async () => {
  thread = threadOf(rowsOf(1, false));
  const page = (projectSessionId?: string) => (
    <SessionPage sessionId="ses_test" projectId="p_test" projectSessionId={projectSessionId} onBack={noop} onOpenDrawer={noop} onOpenRightDrawer={noop} />
  );
  const panelButtons = () => tree!.root.findAll((node) => typeof node.type === 'string' && node.props.accessibilityLabel === 'Previews and files');
  await act(async () => { tree = create(page('kses_test')); });
  expect(panelButtons()).toHaveLength(1);
  await act(async () => panelButtons()[0].props.onPress());
  expect(calls).toEqual(['panel ses_test']);
  // The two buttons touch: neither one's touch area reaches over the other.
  const more = () => tree!.root.findAll((node) => typeof node.type === 'string' && node.props.accessibilityLabel === 'Session actions')[0];
  expect(panelButtons()[0].props.hitSlop.right).toBeUndefined();
  expect(more().props.hitSlop.left).toBe(0);
  // A thread with no project session behind it has no panel to open.
  await act(async () => tree!.update(page(undefined)));
  expect(panelButtons()).toHaveLength(0);
});
