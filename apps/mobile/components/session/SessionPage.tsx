/**
 * SessionPage — the full session chat view.
 *
 * The transcript, the runtime's status and the pending questions come from
 * `@kortix/sdk`'s session store (`useSessionSync` reads it, the live stream
 * keeps it current); this page only reads them and adds its optimistic sends.
 *
 * A send goes through the server prompt inbox (`createSessionPrompt`) with
 * agent/model/variant and the upload handles of any files (COR-185): the inbox
 * records the sender, which the shared-session avatars read. A sub-agent's
 * thread sends to that sub-agent's own runtime session.
 */

import { SessionFileScope, useOpenSessionFile } from './SessionFileScope';
import { HeldMessages } from './HeldMessages';
import { SessionPendingApprovals } from './SessionPendingApprovals';
import { SessionChangeRequestsButton } from './SessionChangeRequestsButton';
import { SessionChangeRequestSheets, type SessionChangeRequestSheetsRef } from './SessionChangeRequestSheets';
import React, { useMemo, useCallback, useRef, useEffect, useLayoutEffect, useState } from 'react';
import {
  AppState,
  View,
  FlatList,
  Animated,
  Easing,
  Platform,
  type LayoutChangeEvent,
  type NativeSyntheticEvent,
  type NativeScrollEvent,
} from 'react-native';
import { AppRefreshControl } from '@/components/kortix/refresh-control';
import {
  KeyboardController,
  useKeyboardHandler,
  useReanimatedKeyboardAnimation,
} from 'react-native-keyboard-controller';
import { sessionWebUrl } from '@/lib/kortix-web';
import { rowOnScreen, viewableReport, type ViewableReport } from '@/lib/session/row-viewability';
import { BUSY_WORKING_LABEL } from '@/lib/session/busy-status';
import { nextKeyboardInset } from '@/lib/session/keyboard-inset';
import Reanimated, {
  Easing as ReanimatedEasing,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { useReduceMotion } from '@/lib/ui/reduce-motion';
import { scheduleOnRN } from 'react-native-worklets';
import { Text } from '@/components/ui/text';
import { Button } from '@/components/ui/button';
import { useColorScheme } from 'nativewind';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ArrowDownIcon } from '@/lib/icons';
import type { SheetRef } from '@/components/kortix/sheet';
import { FindInChatBar, FindScroll, type ScrollToIndexFailure } from '@/components/session/find-in-chat';
import { useFindInChat } from '@/lib/session/find-in-chat';
import { FLOATING_MENU_CLEARANCE, FloatingMenuButton } from '@/components/session/FloatingMenuButton';
import { HEADER_BUTTON_PT } from '@/components/kortix/header-button';
import { ConnectProviderSheet } from '@/components/session/ConnectProviderSheet';
import { ConnectorAuthSheet } from '@/components/session/ConnectorAuthSheet';
import {
  ConnectorHandoffContext,
  type ConnectorHandoffRequest,
} from '@/components/session/tool/shared/connector-handoff-context';
import { ProjectHeaderActions } from '@/components/session/ProjectHeaderActions';
import { SessionThreadTitle } from '@/components/session/SessionThreadTitle';
import { SessionParticipantStack } from '@/components/session/SessionParticipantStack';
import { SessionParticipantsSheet } from '@/components/session/SessionParticipantsSheet';
import { SubAgentHeaderChip } from '@/components/session/SubAgentHeaderChip';
import { useComposerModels, useProjectDetail, useSessionMessageAuthors, useSessionParticipants } from '@/lib/projects/hooks';
import { hasMultipleMemberAuthors, messageAvatarPerson, participantStack, messageSessionAuthor, type AvatarPerson } from '@/lib/session/participants';
import { stopRefusalMessage, stopSettlementFailed, turnStoppedBy, viewerMayStop } from '@/lib/session/turn-stop';
import { latestAssistantAgent, threadAgents } from '@/lib/session/composer-config';
import { agentRunsProgram, isModelUnavailable } from '@/lib/session/composer-model';
import { offeredModelCount } from '@/lib/session/model-picker';
import type { SubAgentRelation } from '@/lib/session/sub-agents';
import { anchorChangeRequests, sessionChangeRequests } from '@/lib/session/session-change-requests';
import { useQueryClient } from '@tanstack/react-query';
import { reviewKeys, useReviewItems } from '@/lib/review/use-review';
import {
  recoverProjectSession,
  restartProjectSession,
  startProjectSession,
  type ProjectSession,
} from '@/lib/projects/projects-client';
import { getUpgradeGate } from '@/lib/billing/upgrade-gate';
import { useUpgradeSheetStore } from '@/stores/upgrade-sheet-store';
import { haptics } from '@/lib/haptics';
import { subscribeOnlineStatus } from '@/lib/network/use-online-status';
import { playSound } from '@/lib/sounds';
import { requestPushPermissionOnce } from '@/lib/notifications/registration';
import { Icon } from '@/components/ui/icon';
import { MOTION, THEME } from '@/lib/utils/theme';
import { ComposerBottomFade, composerSafeAreaPadding } from '@/components/session/composer-bottom-fade';
import { GlassButtons, useLiquidGlassAvailable } from '@/components/kortix/liquid-glass';

import { seededPromptOf, useThreadWithoutEchoedSeed } from '@/lib/session/first-prompt-seed';
import {
  addOptimisticMessage,
  markOptimisticAccepted,
  removeOptimisticMessage,
  removeSessionMessage,
  sessionMessageIds,
  isOptimisticMessage,
  sessionStatus as readSessionStatus,
  setLocalSessionStatus,
  usePendingPermissions,
  usePendingQuestions,
  useSessionStatus,
} from '@/lib/session/session-store';
import { useToday } from '@/hooks/useToday';
import { useReopenSessionRuntime, useSessionRuntime, useSessionStreamEnd } from '@/components/session/SessionRuntime';
import {
  abortRuntimeSession,
  answerPermission,
  answerQuestion,
  executeRuntimeCommand,
  extractSendErrorMessage,
  promptRuntimeMessage,
  rejectQuestion,
  usePermissionSelfHeal,
  useAnswerSessionAsk,
  useQuestionSelfHeal,
  useSessionAsks,
  useSessionNeedsYou,
  useSessionPrompts,
  useSessionStreamConnected,
  useRuntimeCommands,
  useRuntimeConfig,
  useRuntimeSession,
  useRuntimeSessions,
  useSessionLogOlder,
  useSessionLogRecord,
  useSessionLogThread,
  useSessionMessages,
  useSessionSync,
  useSessionTurnOutcome,
  useSessionWorkingStore,
  useSessionAgentSwitch,
} from '@kortix/sdk/react';
import {
  createSessionPrompt,
  getSessionHealth,
  holdSessionPrompts,
  latestPromptModel,
  notifyHostSignal,
  SESSION_LOG_MINOR,
  SESSION_LOG_SCHEMA,
  sessionLogTurns,
  sessionLogMessageDelivery,
  sessionPromptActions,
  type SessionLogMessage,
  type SessionLogThread,
  type SessionLogTurn,
  type SessionPrompt,
  type SessionPromptDelivery,
} from '@kortix/sdk';
import * as Crypto from 'expo-crypto';
import { promptParts } from '@/lib/session/prompt-parts';
import type { QuestionRequest, Session, SessionStatus } from '@/lib/session/types';
import {
  reuseStableTurns,
  shouldFollowNewTurn,
  shouldReleaseStickOnTouch,
} from '@/lib/session/stable-turns';
import {
  GLIDE_MAX_MS,
  GLIDE_QUIET_MS,
  OWN_SCROLL_MS,
  SEND_GLIDE_ARM_MS,
  chevronVisible,
  distanceFromEnd,
  extentShortfall,
  followsAgainWhenCovered,
  isAtEnd,
  movedTowardEnd,
  nextFollow,
  scrollEnd,
  settleMotion,
  turnTopGap,
  waitForMomentumEnd,
  LIST_END_GAP,
} from '@/lib/session/auto-scroll';
import { openFromEnd, placeOffset, RESTORE_MS, saveReadingPlace } from '@/lib/session/reading-place';
import { mintWireMessageId } from '@/lib/session/wire-message-id';
import { TRANSCRIPT_LOAD_TIMEOUT_MS, transcriptPlaceholder } from '@/lib/session/transcript-placeholder';
import { recordTimeMs } from '@/lib/session/turn-meta';
import {
  resolveTurnTimestampLocale,
  turnTimestampMap,
} from '@/lib/session/turn-timestamps';
import {
  sendIdsFor,
  serverHeldSendIds,
  threadWithFailedSends,
  unsentFailedSends,
  autoRetryableSends,
  useFailedSendStore,
  useFailedSends,
  type SendIds,
  type ServerHeldSendIds,
} from '@/lib/session/failed-sends';
import { optimisticUserParts } from '@/lib/session/optimistic-parts';
import { draftKey } from '@/lib/session/composer-draft';
import {
  buildSessionRefsBlock,
  editResendAttachments,
  interruptedTurnIds,
  rewindHiddenMessageIds,
  webSpace,
  type MessageAttachment,
} from '@/lib/session/user-message';
import {
  isSuppressedFailedCompaction,
  lastCompactionTurnIndex as findLastCompactionTurnIndex,
  suppressWorkingTurnBusy as findSuppressWorkingTurnBusy,
  transcriptBusyRowVisible,
} from '@/lib/session/turn-body';
import { unsupportedFeatureMessage, useRuntimeSupports } from '@/lib/session/runtime-capabilities';
import { useToast } from '@/components/kortix/toast-provider';
import {
  accessAsksFrom,
  mergePendingPermissions,
  parkedAskIdMap,
} from '@/lib/session/permission-prompt';
import { useTabStore } from '@/stores/tab-store';
import { useMessageQueueStore } from '@/stores/message-queue-store';
import { QueuePanel } from './QueuePanel';
import { pendingQueueRows } from '@/lib/session/queue-undo';
import { useSessionPromptRequestStore } from '@/stores/session-prompt-request-store';
import { useSandboxContext } from '@/contexts/SandboxContext';
import { useAuthContext } from '@/contexts/AuthContext';
import { useTranslation } from 'react-i18next';
import type { Command } from '@/lib/session/runtime-data';
import { useResolvedConfig, type ResolvedConfig } from '@/lib/session/local-config';
import { log } from '@/lib/logger';

import {
  SessionChatInput,
  type PromptOptions,
  type SendAttachments,
  type TrackedMention,
} from './SessionChatInput';
import { SandboxHealthPill } from './SandboxHealthPill';
import { OlderMessagesButton } from '@/components/session/older-messages-button';
import { SessionIssueCard } from './SessionIssueCard';
import { TranscriptPlaceholder } from './TranscriptPlaceholder';
import { OPENS_AT_END, useTailTurns } from './use-tail-turns';
import { uncoverNextPage } from '@/lib/session/next-page';
import { plainMessage, type SessionIssue } from '@/lib/session/session-issue';
import { OLDER_HOLD_POSITION_MS, THREAD_KEEP_MESSAGES, THREAD_TRIM_MESSAGES } from '@/lib/session/older-history';
import { useRouter } from 'expo-router';
import type { UserMessageUploadStatus } from './turn/user-message';
import { SessionTurn } from './SessionTurn';
import { useAgentRunLayout, type AgentRunLayout, type AgentRunRowProps } from '@/lib/session/agent-runs';
import { createRowStore, useRowStore, type RowStore } from '@/lib/session/turn-row-store';
import { SessionBusyIndicator } from './session-busy-indicator';
import { CompactionMarker } from './turn/compaction-divider';
import { QuestionPrompt } from './QuestionPrompt';
import { PermissionPromptCard } from './PermissionPromptCard';
import { SessionAccessPrompt } from './SessionAccessPrompt';
import { MarkdownActionsProvider } from '@/components/markdown/inline-code';
import { SessionChangeRequestsProvider } from './SessionChangeRequestsProvider';
import { ToolFilePreviewHost } from '@/components/session/tool/shared/navigation';
import { SandboxPreviewSheet } from '@/components/session/SandboxPreviewSheet';
import { SessionPanelSheet } from '@/components/session/SessionPanelSheet';
import { ActivitySheetHost } from '@/components/session/turn/activity-sheet';
import type { PermissionReply } from '@/components/session/tool/tool-part-renderer';
import { ProjectHero } from '@/components/session/ProjectHero';

interface SessionPageProps {
  sessionId: string;
  /** The session's project: its model catalog is the thread's model list. */
  projectId?: string;
  /** The project session row's id: a send with files posts to its prompt inbox (COR-185). */
  projectSessionId?: string;
  onBack: () => void;
  onOpenDrawer?: () => void;
  /** Opens the session actions sheet (floating chrome's `···`). */
  onOpenRightDrawer?: () => void;
  /**
   * Opens the same sheet, straight to its Rename view (COR-140) — what the
   * header's title tap uses, so there is exactly one rename implementation.
   * Omit while the sheet has nowhere to open yet (the project session row
   * has not resolved) — the same guard `onOpenRightDrawer` already needs.
   */
  onRenamePress?: () => void;
  /**
   * Opens the same sheet, straight to its Share view: the People sheet's Add
   * people. Omit when the viewer may not change the session's access.
   */
  onAddPeople?: () => void;
  /**
   * The title to show in the header (COR-140): `sessionDisplayTitle` of the
   * project session, when the caller has resolved one. Falls back to the
   * runtime session's own `title` — the only signal available for a
   * sub-agent thread, which has no project-session row of its own.
   */
  sessionTitle?: string;
  /** A mark before the header title: the Bot's pixel mark when the thread is a Bot chat. */
  sessionTitleLeading?: React.ReactNode;
  /**
   * The open session's sub-agent relation (COR-162): `subAgentRelation` over
   * the project session rows — the relation the session list nests by. The
   * caller computes it; this page only renders it.
   */
  subAgentRelation?: SubAgentRelation | null;
  /** Opens the sub-agent list (ProjectScreen's `SubAgentListSheet`), for a thread with no `···` menu to hold it. */
  onOpenSubAgents?: () => void;
  /** Opens a project session: the parent. */
  onOpenProjectSession?: (session: ProjectSession) => void;
  /** The model sheet's Agent tab `+`: starts a new session that creates an agent. */
  onCreateAgent?: () => void;
  /** The agent the project session was created with (`agent_name`): the composer's agent until a pick. */
  boundAgentName?: string | null;
  /** The project session row. Its model pin is the model the composer opens on. */
  projectSession?: { metadata?: Record<string, unknown> | null; can_manage_lifecycle?: boolean } | null;
  /** True when the right drawer is currently open — swaps the grid icon for an X */
}

// Module-level empty values: a `?? []` default creates a new array on every
// render and defeats every memo downstream.
function frozenEmpty<T>(): T[] {
  return Object.freeze([]) as unknown as T[];
}
const EMPTY_QUESTIONS = frozenEmpty<QuestionRequest>();
const EMPTY_TURNS = frozenEmpty<SessionLogTurn>();
const EMPTY_MESSAGES = frozenEmpty<SessionLogThread['messages'][number]>();
const EMPTY_SESSIONS = frozenEmpty<Session>();
const EMPTY_COMMANDS = frozenEmpty<Command>();
const EMPTY_IDS = frozenEmpty<string>();
const NO_TURN_CHANGES: ReturnType<typeof anchorChangeRequests> = new Map();
const EMPTY_PROMPTS = frozenEmpty<SessionPrompt>();
const EMPTY_UPLOAD_STATUS_MAP: ReadonlyMap<string, UserMessageUploadStatus> = new Map();
/** No failed send to check: nothing to look up. */
const NOTHING_HELD: ServerHeldSendIds = { messageIds: new Set(), clientMessageIds: new Set() };
/** No runtime session: `useSessionMessages` reads nothing and never re-renders. */
const DETACHED_ROWS = { projectId: '', sessionId: '', runtimeSessionId: null };

/** A thread with no message yet: failed sends of a session whose transcript is empty still need one. */
function emptyThread(threadId: string): SessionLogThread {
  return {
    schema: SESSION_LOG_SCHEMA, v: SESSION_LOG_MINOR, thread_id: threadId, parent_thread_id: null, spawned_by: null,
    agent: null, title: null, created_at: '', messages: [],
  };
}

/** A user bubble painted for a prompt the log does not hold yet: this device's optimistic send or the SDK's inbox copy. */
function isPaintedPrompt(sessionId: string, message: SessionLogMessage): boolean {
  return isOptimisticMessage(sessionId, message.message_id) || sessionLogMessageDelivery(message) !== null;
}

/** First valid epoch ms for a turn: its user prompt time, else its first reply time. */
function turnTimestampMs(turn: SessionLogTurn): number | null {
  const userMs = recordTimeMs(turn.user.created_at);
  if (userMs != null && userMs > 0) return userMs;
  const assistantMs = recordTimeMs(turn.assistant[0]?.created_at);
  return assistantMs != null && assistantMs > 0 ? assistantMs : null;
}

/** Returns the previous array while its elements are reference-equal to `next`. */
function useShallowStableArray<T>(next: T[]): T[] {
  const ref = useRef(next);
  const prev = ref.current;
  if (prev !== next && (prev.length !== next.length || prev.some((item, i) => item !== next[i]))) {
    ref.current = next;
  }
  return ref.current;
}

// FlatList window. The render unit is a whole turn, so the window is kept
// small. The first `INITIAL_TURNS_TO_RENDER` cells stay mounted for the life
// of the list (VirtualizedList keeps its initial region), so that count stays
// low; opening a thread jumps to the end instead of rendering every turn.
const INITIAL_TURNS_TO_RENDER = 4;
/** The composer's height the last time a thread was open. */
let lastComposerHeight = 0;
const noopRestore = () => {};
/** One page of a session's change requests: the server's ceiling. */
const SESSION_CHANGES_LIMIT = 200;

/** The transcript re-renders at most once per this interval while a reply streams. */
const TRANSCRIPT_RENDER_INTERVAL_MS = 64;

/** How long a pull-to-refresh shows its spinner: the re-read is one bounded tail page. */
const PULL_REFRESH_SPINNER_MS = 800;

/**
 * Keeps the first visible turn in place while older turns prepend, and while
 * the reader scrolls up into them (COR-144, KRTX-6207). Off for a thread that
 * follows its end: it would move the list under the auto-scroll physics.
 */
const MAINTAIN_FIRST_VISIBLE = { minIndexForVisible: 0 } as const;
const VIEWABILITY_CONFIG = { itemVisiblePercentThreshold: 1 } as const;
/**
 * iOS: the list draws past its bottom edge. The keyboard is Liquid Glass and
 * shows what lies under it; the list ends at the keyboard, so without this
 * only the flat page is under the keyboard and it reads as a solid panel.
 * The later rows now draw under the keyboard, as in Messages. Layout and
 * scroll geometry do not change.
 */
const LIST_DRAWS_UNDER_KEYBOARD = Platform.OS === 'ios' ? ({ overflow: 'visible' } as const) : undefined;

function connectorRefusalFromError(
  error: unknown,
): { message: string; connector: { slug: string; name: string } | null } | null {
  if (!error || typeof error !== 'object') return null;
  const holder = error as Record<string, unknown>;
  const body =
    (['data', 'details', 'body']
      .map((key) => holder[key])
      .find((candidate): candidate is Record<string, unknown> => !!candidate && typeof candidate === 'object') ??
      holder);
  if (body.code !== 'CONNECTOR_CONNECTION_REQUIRED') return null;
  const listed = [body.connector_connections, body.connectorConnections].find(Array.isArray) as unknown[] | undefined;
  let connector: { slug: string; name: string } | null = null;
  for (const entry of listed ?? []) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.slug === 'string' && item.slug) {
      connector = {
        slug: item.slug,
        name: typeof item.name === 'string' && item.name ? item.name : item.slug,
      };
      break;
    }
  }
  const message =
    (typeof body.message === 'string' && body.message.trim()) ||
    (typeof body.error === 'string' && body.error.trim()) ||
    'Connect the required integration to continue.';
  return { message, connector };
}

function SessionPageImpl({ sessionId, projectId, projectSessionId, onBack, onOpenDrawer, onOpenRightDrawer, onRenamePress, onAddPeople, sessionTitle, sessionTitleLeading, subAgentRelation: subAgentRelationValue, onOpenSubAgents, onOpenProjectSession, onCreateAgent, boundAgentName, projectSession }: SessionPageProps) {
  const router = useRouter();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const pageBackground = isDark ? THEME.dark.background : THEME.light.background;
  const insets = useSafeAreaInsets();
  // Top inset for the message list. The chrome is the floating menu button
  // only (the static header bar is gone, COR-140): the list would start under
  // the status bar and that button — inset it below them
  // (FLOATING_MENU_CLEARANCE, where the top fade ends).
  const listTopInset = insets.top + FLOATING_MENU_CLEARANCE;
  // The composer card rests on the safe-area line: the bottom area pads the
  // inset minus the composer's own 12pt (`pb-3`), so the gap is
  // `max(insets.bottom, 12)`, not `insets.bottom + 12` (KRTX-2930). While the
  // keyboard is up the indicator is covered, so this padding collapses with the
  // keyboard's progress: the composer then sits its own 12pt above the
  // keyboard, the same gap as the project home composer (design.md §5).
  const bottomInset = composerSafeAreaPadding(insets.bottom);
  const { progress: keyboardProgress, height: providerKeyboardHeight } = useReanimatedKeyboardAnimation();
  // Keyboard height settled after animation ends (updated once on `onEnd`,
  // never per frame). Keeps list end-padding accurate without Yoga layout
  // thrashing during keyboard open/close/drag.
  const [settledKeyboardHeight, setSettledKeyboardHeight] = useState(0);
  // The last thread's composer height: the first paint already ends above it.
  const [composerHeight, setComposerHeight] = useState(lastComposerHeight);
  // This thread is on screen: the drawer's cover can come down.
  useEffect(() => {
    uncoverNextPage();
  }, [sessionId]);
  const settledKeyboardRef = useRef(0);
  const settleRef = useRef<() => void>(() => {});
  const settleFrameRef = useRef<number | null>(null);
  const scheduleSettle = useCallback(() => {
    if (settleFrameRef.current !== null) return;
    settleFrameRef.current = requestAnimationFrame(() => {
      settleFrameRef.current = null;
      settleRef.current();
    });
  }, []);
  const followIfCoveredRef = useRef<(previousCover: number, nextCover: number) => void>(() => {});
  const handleKeyboardSettled = useCallback(
    (height: number) => {
      const next = Math.max(0, Math.round(height));
      if (settledKeyboardRef.current === next) return;
      followIfCoveredRef.current(settledKeyboardRef.current, next);
      settledKeyboardRef.current = next;
      setSettledKeyboardHeight(next);
      scheduleSettle();
    },
    [scheduleSettle],
  );
  // Track keyboard height on the UI thread and lift ONLY the floating composer
  // via GPU-composited `translateY` (zero per-frame Yoga layout).
  const keyboardInset = useSharedValue(0);
  useLayoutEffect(() => {
    const initial = Math.max(0, Math.round(-providerKeyboardHeight.value));
    keyboardInset.value = initial;
    if (initial !== settledKeyboardRef.current) {
      settledKeyboardRef.current = initial;
      setSettledKeyboardHeight(initial);
    }
  }, [keyboardInset, providerKeyboardHeight]);
  useKeyboardHandler(
    {
      onStart: (e) => {
        'worklet';
        keyboardInset.value = nextKeyboardInset(keyboardInset.value, 'start', e.height);
      },
      onMove: (e) => {
        'worklet';
        keyboardInset.value = nextKeyboardInset(keyboardInset.value, 'move', e.height);
      },
      onInteractive: (e) => {
        'worklet';
        keyboardInset.value = nextKeyboardInset(keyboardInset.value, 'interactive', e.height);
      },
      onEnd: (e) => {
        'worklet';
        const next = nextKeyboardInset(keyboardInset.value, 'end', e.height);
        keyboardInset.value = next;
        scheduleOnRN(handleKeyboardSettled, next);
      },
    },
    [handleKeyboardSettled],
  );
  const bottomStaticStyle = useMemo(() => ({ paddingBottom: bottomInset }), [bottomInset]);
  const composerTranslateStyle = useAnimatedStyle(() => {
    const shift = Math.max(0, keyboardInset.value - bottomInset * keyboardProgress.value);
    return { transform: [{ translateY: -shift }] };
  });
  // Static end padding below the last turn: updated only when the composer
  // resizes or when the keyboard settles — never per keyboard frame.
  const endPaddingStyle = useMemo(
    () => ({ height: composerHeight + Math.max(bottomInset, settledKeyboardHeight) + LIST_END_GAP }),
    [composerHeight, bottomInset, settledKeyboardHeight],
  );
  const { sandboxUrl } = useSandboxContext();
  // Declared early: `handleStop` (below) needs it for a failed-abort toast.
  const toast = useToast();
  const { t, i18n } = useTranslation();
  const flatListRef = useRef<FlatList>(null);
  const currentOffsetRef = useRef(0);

  // The bound session's runtime (`SessionRuntimeProvider`): the SDK confirmed
  // it ready, points every runtime call at it and keeps its live stream open.
  // Null for a frame after the sandbox switches in, and on the debug screens.
  const runtime = useSessionRuntime();
  // `useSession` returns a new object on every render. Event handlers read the
  // latest one here, so they keep their identity and the memoized transcript
  // and composer do not render again. Render output reads `runtime` itself.
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const runtimeReady = !!runtime?.switched;
  // This thread shows a sub-agent of the session, in its own runtime session.
  // Unknown root (still resolving) reads as the root thread.
  const rootSessionId = runtime?.runtimeSessionId ?? null;
  const isSubThread = rootSessionId !== null && rootSessionId !== sessionId;
  // A sub-agent whose runtime refused a message (it takes prompts on the
  // session's root only): the thread stays readable, its composer is off.
  const [subThreadReadOnly, setSubThreadReadOnly] = useState(false);
  useEffect(() => setSubThreadReadOnly(false), [sessionId]);

  // Session metadata
  const { data: session } = useRuntimeSession(runtimeReady ? sessionId : '');
  const { data: allSessions = EMPTY_SESSIONS } = useRuntimeSessions(runtimeReady);

  // The transcript, from the SDK: the saved copy first, one tail read once the
  // runtime is bound, then the live stream. The newest page only: `loadOlder`
  // pulls the next older page (COR-144). The saved copy is the session log
  // (`useSession` reads its page): a sub-agent's thread loads by
  // `useSessionLogThread`, and older pages are the log's (`GET …/log?before_seq=`).
  // No v1 transcript (`GET …/transcript`) is read, whatever the log answers.
  const kortixSessionScope = projectId && projectSessionId ? `${projectId}/${projectSessionId}` : undefined;
  const onLog = useSessionLogRecord({ sessionId: projectSessionId ?? '' }) !== null;
  // The session stream (R5.3): while it is up, the SDK's tail and ask polls
  // stand down — the box's ring replays what a reconnect missed.
  const streamConnected = useSessionStreamConnected(projectId ?? '', projectSessionId ?? '');
  const streamEnded = useSessionStreamEnd(projectId ?? '', projectSessionId ?? '');

  // Mid-session runtime drop / stop / revocation recovery state. Only active
  // for root threads bound to a project session; a sub-thread or an unbound
  // preview renders nothing here.
  const canManageLifecycle = projectSession?.can_manage_lifecycle !== false;
  const [recoveringRuntime, setRecoveringRuntime] = useState(false);
  useEffect(() => setRecoveringRuntime(false), [projectSessionId]);
  const openSessionRef = useRef(projectSessionId);
  openSessionRef.current = projectSessionId;
  const reopenRuntime = useReopenSessionRuntime();
  const midSessionIssue = useMemo<SessionIssue | null>(() => {
    if (isSubThread || !projectId || !projectSessionId) return null;
    const ended = streamEnded?.reason;
    if (ended === 'revoked' || ended === 'forbidden' || ended === 'not_found') return 'missing';
    if (ended === 'unauthorized') return 'signedOut';
    if (!runtime) return null;
    if (runtime.reason === 'runtime_identity_unavailable') return 'lost';
    if (runtime.stage === 'stopped') return 'stopped';
    // Not `runtime.isError`: it also counts one failed background read, which a
    // lost connection causes. The offline banner and the health pill say that.
    if (runtime.stage === 'failed' || Boolean(runtime.failure) || Boolean(runtime.startError)) return 'dropped';
    return null;
  }, [
    isSubThread,
    projectId,
    projectSessionId,
    streamEnded,
    runtime?.reason,
    runtime?.stage,
    runtime?.failure,
    runtime?.startError,
  ]);

  const handleMidSessionResume = useCallback(async () => {
    if (!projectId || !projectSessionId || recoveringRuntime) return;
    haptics.tap();
    setRecoveringRuntime(true);
    try {
      await startProjectSession(projectId, projectSessionId);
      // Another session took this page while the request ran.
      if (openSessionRef.current !== projectSessionId) return;
      if (midSessionIssue === 'signedOut') {
        reopenRuntime();
        return;
      }
      runtimeRef.current?.retry();
      notifyHostSignal('retry');
    } catch (err) {
      const gate = getUpgradeGate(err);
      if (gate) {
        useUpgradeSheetStore.getState().openUpgradeSheet(gate);
        return;
      }
      log.error('[SessionPage] Mid-session resume failed:', err);
      toast.error(plainMessage(extractSendErrorMessage(err)) ?? 'Could not resume the session. Try again.');
    } finally {
      setRecoveringRuntime(false);
    }
  }, [projectId, projectSessionId, recoveringRuntime, midSessionIssue, reopenRuntime, toast]);

  const handleMidSessionRestart = useCallback(async () => {
    if (!projectId || !projectSessionId || recoveringRuntime || !canManageLifecycle) return;
    haptics.tap();
    setRecoveringRuntime(true);
    const lost = midSessionIssue === 'lost';
    try {
      await (lost ? recoverProjectSession : restartProjectSession)(projectId, projectSessionId);
      if (openSessionRef.current !== projectSessionId) return;
      runtimeRef.current?.retry();
      notifyHostSignal('retry');
    } catch (err) {
      log.error('[SessionPage] Mid-session restart failed:', err);
      toast.error(
        plainMessage(extractSendErrorMessage(err)) ??
          (lost ? 'Could not continue the session. Try again.' : 'Could not restart the session. Try again.'),
      );
    } finally {
      setRecoveringRuntime(false);
    }
  }, [projectId, projectSessionId, recoveringRuntime, canManageLifecycle, midSessionIssue, toast]);
  // The card hides the composer: a keyboard left open would type into nothing.
  useEffect(() => {
    if (midSessionIssue) KeyboardController?.dismiss?.();
  }, [midSessionIssue]);

  const handleHealthPress = useCallback(() => {
    haptics.tap();
    notifyHostSignal('retry');
    runtimeRef.current?.retry();
    if (!sandboxUrl) {
      toast.info('Reconnecting…');
      return;
    }
    void getSessionHealth(sandboxUrl.replace(/\/$/, ''), { signal: AbortSignal.timeout(8_000) })
      .then((result) => {
        if (result.ok) {
          toast.info('Connected again.');
        } else {
          toast.error('Still not connected. Trying again…');
        }
      })
      .catch(() => {
        toast.error('Still not connected. Trying again…');
      });
  }, [sandboxUrl, toast]);

  const sync = useSessionSync(sessionId, {
    kortixSessionScope,
    streamConnected,
    networkEnabled: runtimeReady,
    savedChild: isSubThread,
    // The rows are read below, paced: a streamed delta does not re-render this hook.
    subscribeMessages: false,
  });
  const logOlder = useSessionLogOlder(
    { projectId: projectId ?? '', sessionId: projectSessionId ?? '' },
    isSubThread ? sessionId : undefined,
    { enabled: onLog },
  );
  const { hasOlder, isLoadingOlder, loadOlder } = onLog ? logOlder : sync;
  const olderFailed = onLog && logOlder.olderFailed;
  const { retryTranscript } = sync;
  const loadOlderRef = useRef(loadOlder);
  loadOlderRef.current = loadOlder;

  // Pull to refresh (Jay, 2026-09-23): re-reads this session's transcript
  // (the SDK's tail reconcile) — the chat refreshes, the page does not
  // remount. Only a pull shows the spinner.
  const [pulling, setPulling] = useState(false);
  const pullTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handlePullRefresh = useCallback(() => {
    haptics.tap();
    setPulling(true);
    retryTranscript();
    if (pullTimerRef.current) clearTimeout(pullTimerRef.current);
    pullTimerRef.current = setTimeout(() => setPulling(false), PULL_REFRESH_SPINNER_MS);
  }, [retryTranscript]);
  useEffect(
    () => () => {
      if (pullTimerRef.current) clearTimeout(pullTimerRef.current);
    },
    [],
  );

  // The thread, from the session log: the root thread, or a sub-agent's by
  // its runtime id. While the store holds the session log it holds the API's
  // v2 records, else the `fromV1` view of the v1 rows. At most once per 64 ms:
  // applying every 16 ms stream batch saturated the JS thread and blocked tab
  // switches and drawer opens while the assistant was streaming.
  const threadSource = useMemo(
    () => ({ projectId: projectId ?? '', sessionId: projectSessionId ?? '', runtimeSessionId: sessionId }),
    [projectId, projectSessionId, sessionId],
  );
  // The prompt inbox. The SDK already merges stamped polls, actions and
  // stream observations; a second list reader could overwrite a fresh frame
  // with a stale snapshot.
  const {
    prompts: inboxRows,
    sent,
    paired,
    refetch: refreshQueue,
    remove: removeQueued,
    retry: retryQueued,
    interrupt: interruptQueued,
  } = useSessionPrompts(projectId, projectSessionId, { enabled: !isSubThread });
  const inbox = useMemo(() => ({ prompts: inboxRows, sent }), [inboxRows, sent]);
  // Without the first prompt's seed once the log holds its echo. The inbox
  // lets the SDK pair a re-minted echo with the bubble sent under the old id,
  // and paint the prompts the log does not hold yet.
  const storeThread = useThreadWithoutEchoedSeed(
    sessionId,
    useSessionLogThread(threadSource, isSubThread ? sessionId : undefined, {
      throttleMs: TRANSCRIPT_RENDER_INTERVAL_MS,
      prompts: inbox,
    })
  );
  const sessionStatus = useSessionStatus(sessionId);
  const liveQuestions = usePendingQuestions(sessionId);
  // Asks that parked (web's `parkedAsks`): a message sent while a question
  // is open, such as a clarification, parks the question server-side and
  // drops it from the live list. It still waits on the user, so it keeps its
  // card, and it is answered through the asks API.
  const asksEnabled = Boolean(projectId && projectSessionId);
  const parkedAsks = useSessionNeedsYou(projectId ?? '', projectSessionId ?? '', { enabled: asksEnabled }).asks;
  const refetchAsks = useSessionAsks(projectId ?? '', { enabled: asksEnabled }).refetch;
  // The function alone: the mutation object is new on every render, and a handler that
  // depended on it re-rendered every turn of the thread each time.
  const { mutateAsync: answerParkedAsk } = useAnswerSessionAsk(projectId ?? '');
  // The question a clarification was just sent about: shown while it moves
  // from the live list to the parked asks, so its card (and the picks in it)
  // does not drop out in between.
  const [heldQuestion, setHeldQuestion] = useState<QuestionRequest | null>(null);
  const pendingQuestions = useMemo(() => {
    const live = new Set(liveQuestions.map((q) => q.id));
    const parked = parkedAsks
      .filter((ask) => ask.kind === 'question' && ask.question && !live.has(ask.request_id))
      .map((ask): QuestionRequest => ({
        id: ask.request_id,
        sessionID: sessionId,
        questions: ask.question!.questions as QuestionRequest['questions'],
      }));
    const merged = parked.length ? [...liveQuestions, ...parked] : liveQuestions;
    if (heldQuestion && !merged.some((q) => q.id === heldQuestion.id)) return [heldQuestion, ...merged];
    return merged;
  }, [liveQuestions, parkedAsks, sessionId, heldQuestion]);
  // The hold ends once the parked asks list the question, or after 20 s.
  // While the question is still live the hold adds nothing (the id is listed once).
  useEffect(() => {
    if (!heldQuestion) return;
    if (parkedAsks.some((ask) => ask.request_id === heldQuestion.id)) {
      setHeldQuestion(null);
      return;
    }
    const timer = setTimeout(() => setHeldQuestion(null), 20_000);
    return () => clearTimeout(timer);
  }, [heldQuestion, parkedAsks]);
  const livePermissions = usePendingPermissions(sessionId);
  const parkedAskIdByRequest = useMemo(() => parkedAskIdMap(parkedAsks), [parkedAsks]);
  const pendingPermissions = useMemo(
    () => mergePendingPermissions(livePermissions, parkedAsks, sessionId),
    [livePermissions, parkedAsks, sessionId],
  );
  const accessAsks = useMemo(() => accessAsksFrom(parkedAsks), [parkedAsks]);

  // Is the thread working? The session's own thread reads the SDK's projection
  // over the server's turn (`useSession().isBusy`, the rule web uses): a status
  // frame lost while the app was in the background cannot leave it working. A
  // sub-agent thread has no turn of its own, so its stream status decides, as
  // it does before the runtime is bound.
  const streamBusy = sessionStatus?.type === 'busy' || sessionStatus?.type === 'retry';
  const isBusy = runtime && !isSubThread ? runtime.isBusy : streamBusy;
  // In a shared session only the member who prompted the running turn, the
  // owner or a project manager may stop it (`useSession().canStop`). Anyone
  // else gets no Stop; a send while the turn runs still queues.
  const canStop = viewerMayStop(runtime);
  // The SDK tracks compaction for the session's root (a compaction this device
  // started, or one the runtime reports).
  const isCompacting = !isSubThread && !!runtime?.isCompacting;

  // ── Self-heal: restore pending requests after a reload or a missed event ──
  // A `question.asked` or `permission.asked` frame sent while no stream was up
  // is lost, and the agent then waits on a blocked tool call with nothing
  // above the composer. The SDK re-reads the runtime's pending lists while a
  // question tool (or a gated tool) runs with nothing pending in the store.
  // The SDK's self-heal reads the runtime's rows; they are read only while the
  // stream is down (the only time the self-heal runs), so they cost no render otherwise.
  const healRows = useSessionMessages(runtimeReady && !streamConnected ? threadSource : DETACHED_ROWS, {
    throttleMs: TRANSCRIPT_RENDER_INTERVAL_MS,
  });
  useQuestionSelfHeal(sessionId, healRows, { enabled: runtimeReady && !streamConnected });
  usePermissionSelfHeal(sessionId, healRows, { enabled: runtimeReady && !streamConnected });

  // ── Message Queue ──────────────────────────────────────────────────────
  const queuedMessages = useShallowStableArray(useMemo(() => {
    if (inboxRows.length === 0 || isSubThread) return EMPTY_PROMPTS;
    const confirmedIds = new Set(
      // Any real message claims its id, whatever its role: a row naming an
      // id the transcript already holds is not waiting.
      storeThread?.messages.filter((message) => !isPaintedPrompt(sessionId, message)).map((message) => message.message_id),
    );
    return pendingQueueRows(inboxRows, sent, confirmedIds);
  }, [inboxRows, isSubThread, sent, sessionId, storeThread]));

  // Move pre-upgrade local rows into the durable inbox before removing them.
  useEffect(() => {
    if (!projectId || !projectSessionId || isSubThread) return;
    let cancelled = false;
    void (async () => {
      await useMessageQueueStore.getState().hydrate();
      for (const row of useMessageQueueStore.getState().getSessionMessages(sessionId)) {
        if (cancelled) break;
        try {
          const result = await createSessionPrompt(projectId, projectSessionId, {
            clientMessageId: row.id, messageId: mintWireMessageId({ nowMs: row.timestamp, knownMessageIds: [] }),
            parts: [{ type: 'text', text: row.text }], placement: 'composer',
            clientSentAtMs: row.timestamp, remintOnDelivery: true,
          });
          if (result.state === 'failed') break;
          useMessageQueueStore.getState().remove(row.id);
          void refreshQueue();
        } catch { break; } // Keep this and later rows for the next attempt, in order.
      }
    })();
    return () => { cancelled = true; };
  }, [projectId, projectSessionId, sessionId, isSubThread, refreshQueue]);

  // A failed send is not in the transcript (the server never had it): it
  // stays in the thread from its own store, with "Not sent · Try again",
  // where the user sent it (`threadWithFailedSends`). A send the server holds
  // is not failed: its request arrived and only the answer was lost (a
  // timeout, a dropped connection). Its log message, inbox row or `sent` entry
  // proves it, and the copy leaves the store.
  const storedFailedSends = useFailedSends(sessionId);
  const serverHeld = useMemo(
    () =>
      Object.keys(storedFailedSends).length === 0
        ? NOTHING_HELD
        : serverHeldSendIds({ messages: storeThread?.messages, prompts: inboxRows, sent }),
    [storedFailedSends, storeThread, inboxRows, sent],
  );
  const failedSends = useMemo(() => unsentFailedSends(storedFailedSends, serverHeld), [storedFailedSends, serverHeld]);
  useEffect(() => {
    if (failedSends === storedFailedSends) return;
    for (const messageId of Object.keys(storedFailedSends)) {
      if (!(messageId in failedSends)) useFailedSendStore.getState().take(sessionId, messageId);
    }
  }, [sessionId, storedFailedSends, failedSends]);
  const thread = useMemo(() => {
    // One place per prompt: a queue row's bubble waits in the queue. Only a
    // bubble painted for a prompt (this device's send, or the SDK's copy of an
    // inbox row) is hidden; any member can pick a row's ids, so a real
    // message is never dropped by one.
    let shown = storeThread;
    // Nothing queued (most of the time): a streamed update does not walk the thread.
    if (shown && queuedMessages.length > 0) {
      const queuedIds = new Set(queuedMessages.flatMap((row) => [row.message_id, row.wire_message_id]));
      const kept = shown.messages.filter((message) => !(queuedIds.has(message.message_id) && isPaintedPrompt(sessionId, message)));
      if (kept.length < shown.messages.length) shown = { ...shown, messages: kept };
    }
    if (Object.keys(failedSends).length === 0) return shown;
    return threadWithFailedSends(shown ?? emptyThread(sessionId), failedSends);
  }, [sessionId, storeThread, failedSends, queuedMessages]);
  // Handlers read the thread at call time (an edit's rewind).
  const threadRef = useRef(thread);
  threadRef.current = thread;

  const { switchAgent, pendingSwitch } = useSessionAgentSwitch(projectId, projectSessionId, (error) =>
    toast.error(extractSendErrorMessage(error) || 'Could not switch the agent.'),
  );
  // What a send names. A pick that is still switching the session settles
  // first (KRTX-5912): the message runs the picked agent, with its model, or
  // is not sent. The row names the agent, so the send names none.
  const shownSessionRef = useRef(sessionId);
  shownSessionRef.current = sessionId;
  useEffect(() => {
    shownSessionRef.current = sessionId;
    return () => { shownSessionRef.current = ''; };
  }, [sessionId]);
  // By thread id, also once its page closed or shows another thread: the agent
  // it runs, the last one picked here, and the session's own models.
  const threadConfigs = useRef<Record<string, { agent?: string; picked?: string; models?: ResolvedConfig['sessionModels'] }>>({});
  const promptOverrides = useCallback(async (options: PromptOptions) => {
    const picked = pendingSwitch();
    if (picked && !(await picked)) throw new Error('The agent switch was refused');
    const named = (model?: PromptOptions['model'] | null, variant?: string | null) => ({ agent: null, model: model ?? null, variant: variant ?? null });
    const shown = shownSessionRef.current === sessionId;
    const config = threadConfigs.current[sessionId];
    // Also a pick that settled while this send's uploads ran.
    const switched = picked || (options.agent && options.agent !== config?.agent);
    if (!switched) return named(options.model, options.variant);
    if (shown) return named(resolvedRef.current.modelKey, resolvedRef.current.variant);
    // Nothing here resolved the new agent's default: only the session's own model is still right.
    const keeps = config?.models?.some((own) => own.providerID === options.model?.providerID && own.modelID === options.model.modelID);
    return keeps ? named(options.model, options.variant) : named();
  }, [pendingSwitch, sessionId]);

  // The composer calls this while a turn runs: the running turn reads the
  // message at its next step (`steer`, D9.1). A prompt request from another
  // screen waits for the turn (`queue`).
  const handleEnqueue = useCallback(async (
    text: string,
    options: PromptOptions,
    mentions?: TrackedMention[],
    delivery: SessionPromptDelivery = 'steer',
    // False: the caller holds no draft, so a message that was not queued stays
    // in the thread with "Not sent · Try again".
    draftKept = true,
  ) => {
    if (!projectId || !projectSessionId) {
      toast.error('No session to queue a prompt');
      throw new Error('No project session to queue a prompt');
    }
    const nowMs = Date.now();
    const clientMessageId = Crypto.randomUUID();
    const messageId = mintWireMessageId({
      nowMs,
      knownMessageIds: sessionMessageIds(sessionId),
    });
    const sessionMentions = mentions?.filter((m) => m.kind === 'session' && m.value);
    const finalText = sessionMentions?.length
      ? `${text}\n\n${buildSessionRefsBlock(sessionMentions.map((m) => ({ id: m.value ?? '', title: m.label })))}`
      : text;
    const keep = () => {
      if (draftKept) return;
      useFailedSendStore.getState().markFailed(sessionId, messageId, { text, options, mentions, clientMessageId, messageId, failedAtMs: nowMs });
    };
    // Outside the `try`: a refused pick says why in its own toast.
    const overrides = await promptOverrides(options).catch((error) => { keep(); throw error; });
    try {
      const result = await createSessionPrompt(projectId, projectSessionId, {
        clientMessageId, messageId, parts: [{ type: 'text', text: finalText }],
        delivery, clientSentAtMs: nowMs,
        overrides,
      });
      if (result.state === 'failed') throw new Error('Prompt delivery was refused');
      void refreshQueue();
    } catch (error) {
      log.error('[SessionPage] Could not queue prompt:', error);
      toast.error('Could not queue the message. Try again.');
      keep();
      throw error;
    }
  }, [projectId, projectSessionId, sessionId, refreshQueue, toast, promptOverrides]);

  // The draft a question set aside, with the thread it belongs to: an in-place
  // thread swap must not hand it to another thread's composer.
  const [savedInput, setSavedInput] = useState<{ sessionId: string; text: string } | null>(null);
  const savedInputText = savedInput?.sessionId === sessionId ? savedInput.text : '';
  const inputTextRef = useRef('');
  // Wire ids this device sent: their author is the viewer before the server records it.
  const sentHereIds = useRef(new Set<string>());

  // The first pending question for this session (if any)
  const activeQuestion: QuestionRequest | undefined = pendingQuestions[0];
  const hasQuestion = !!activeQuestion;

  // The bottom area swaps the composer for the question card and back. The
  // swap keeps the keyboard as it was: the new field takes the focus only when
  // the keyboard was up at the swap. So a question never raises the keyboard
  // on its own, and never drops it under a user who is typing. Read during
  // render, before the old field unmounts. False at the first mount.
  const bottomFieldId = activeQuestion?.id ?? null;
  const [bottomSwap, setBottomSwap] = useState({ id: bottomFieldId, keepKeyboard: false });
  if (bottomSwap.id !== bottomFieldId) {
    setBottomSwap({
      id: bottomFieldId,
      keepKeyboard: typeof KeyboardController?.isVisible === 'function' ? KeyboardController.isVisible() : false,
    });
  }

  // Save input text when question appears, clear after it's restored
  useEffect(() => {
    if (hasQuestion) {
      setSavedInput({ sessionId, text: inputTextRef.current });
    } else {
      // Question dismissed — savedInputText will be consumed by SessionChatInput's initialText
      // Clear it after a tick so it doesn't persist across future mounts
      const t = setTimeout(() => setSavedInput(null), 100);
      return () => clearTimeout(t);
    }
  }, [hasQuestion]);

  // The server inbox owns admission and drain, including after an app restart.
  const userSentRef = useRef(false);

  // ── Send / Stop handlers (defined early so queue drain logic can reference them) ──

  // The prompt this device acknowledges with Starting: its last idle send, or
  // the connecting view's accepted first send (`messageId: null`, the first turn).
  // Neither a saved transcript nor someone else's queue can create this identity,
  // and a follow-up queued behind it does not replace it.
  const [startingSend, setStartingSend] = useState<{ sessionId: string; messageId: string | null; worked?: true } | null>(
    () => (seededPromptOf(sessionId) ? { sessionId, messageId: null } : null),
  );
  // A failed row stays listed until someone removes it, but nothing waits behind it.
  const hasWaitingPrompts = inboxRows.some((row) => row.state !== 'failed');
  const handleSend = useCallback(
    async (
      text: string,
      options: PromptOptions,
      mentions?: TrackedMention[],
      attachments?: SendAttachments,
      /** A retry's ids (`FailedSend`): the same prompt keeps the same ids. */
      retryIds?: Partial<SendIds> & { autoRetried?: boolean; failedAtMs?: number },
    ) => {
      // No early return when the runtime is not bound yet: the composer has
      // already cleared its draft and files, so a dropped send would lose
      // them. A root send goes to the prompt inbox, which holds it until the
      // computer is ready; a sub-agent send fails visibly.

      // Clear the tracked input text so it isn't saved when a question appears
      inputTextRef.current = '';
      // The turn this send creates scrolls into view with an animation; the
      // thread then sticks to its end again.
      userSentRef.current = true;

      // Process session mentions — append XML refs (same as frontend)
      let finalText = text;
      const sessionMentions = mentions?.filter((m) => m.kind === 'session' && m.value);
      if (sessionMentions && sessionMentions.length > 0) {
        const block = buildSessionRefsBlock(
          sessionMentions.map((m) => ({ id: m.value ?? '', title: m.label })),
        );
        finalText = `${text}\n\n${block}`;
      }

      // Optimistic user message
      // Wire-format id: the thread sorts messages by id as a string, so the
      // optimistic message must sort after the real ones already present.
      // A retry reuses the failed attempt's ids: the prompt inbox dedupes on
      // `clientMessageId`, so a prompt that already landed does not run twice.
      const { clientMessageId, messageId } = sendIdsFor(retryIds, () => ({
        clientMessageId: Crypto.randomUUID(),
        messageId: mintWireMessageId({ nowMs: Date.now(), knownMessageIds: sessionMessageIds(sessionId) }),
      }));
      // The text part (none for an image-only send), then one part per picked
      // file with its device URI: the bubble shows the local thumbnail until
      // the server echo replaces the message.
      const sentAtMs = Date.now();
      sentHereIds.current.add(messageId);
      addOptimisticMessage(sessionId, {
        info: { id: messageId, role: 'user', sessionID: sessionId, time: { created: sentAtMs } },
        parts: optimisticUserParts(finalText, attachments?.files ?? [], sentAtMs),
      });
      if (!isSubThread && !isBusy && !hasWaitingPrompts) setStartingSend({ sessionId, messageId });
      setLocalSessionStatus(sessionId, { type: 'busy' });
      // The receipt holds the session's thread on "working" from this instant
      // until the server's turn answers for the send (`useSession().isBusy`).
      const receiptSessionId = isSubThread ? null : (projectSessionId ?? null);
      if (receiptSessionId) {
        useSessionWorkingStore.getState().noteSendReceipt(receiptSessionId, { messageId, turnId: messageId, atMs: sentAtMs });
      }
      void playSound('send');

      // The prompt never reached the runtime: the message leaves the
      // transcript and stays in the thread from the failed-send store, dimmed,
      // with "Not sent · Try again" (COR-143). A refusal (billing, a missing
      // connector, no access) keeps it too: the composer is already empty.
      const markFailed = () => {
        userSentRef.current = false;
        setStartingSend((sent) => (sent?.messageId === messageId ? null : sent));
        setLocalSessionStatus(sessionId, { type: 'idle' });
        if (receiptSessionId) useSessionWorkingStore.getState().clearSendReceipt(receiptSessionId, messageId);
        removeOptimisticMessage(sessionId, messageId);
        useFailedSendStore.getState().markFailed(sessionId, messageId, {
          text,
          options,
          mentions,
          fileParts: attachments?.fileParts,
          localFiles: attachments?.files,
          clientMessageId,
          messageId,
          // A retry that fails again keeps the first failure's time: the
          // 24 h expiry counts from it.
          failedAtMs: retryIds?.failedAtMs ?? sentAtMs,
          // A send that already went out again on its own is not retried again.
          ...(retryIds?.autoRetried ? { autoRetried: true } : {}),
        });
      };

      // A sub-agent's thread: the prompt inbox delivers to the session's root
      // only, so this prompt goes to the sub-agent's runtime session directly.
      // A runtime that takes prompts on its root only (pi) refuses it: the
      // thread then reads as view-only, with the runtime's own words.
      if (isSubThread) {
        try {
          await promptRuntimeMessage({
            sessionId,
            parts: [{ type: 'text', text: finalText }],
            options: {
              ...(options.model ? { model: options.model } : {}),
              ...(options.agent ? { agent: options.agent } : {}),
              ...(options.variant ? { variant: options.variant } : {}),
            },
            messageID: messageId,
            clientMessageId,
          });
          log.log('[SessionPage] Sub-agent prompt sent');
        } catch (err: any) {
          log.error('[SessionPage] Sub-agent prompt failed:', err?.message || err);
          const status = typeof err?.status === 'number' ? err.status : undefined;
          if (status === 501 || status === 409) {
            // Not a retry-able failure: the runtime never takes it.
            userSentRef.current = false;
            setLocalSessionStatus(sessionId, { type: 'idle' });
            removeOptimisticMessage(sessionId, messageId);
            setSubThreadReadOnly(true);
            toast.error(extractSendErrorMessage(err) || 'This sub-agent takes no messages.');
            return;
          }
          markFailed();
        }
        return;
      }

      // The server prompt inbox, carrying the upload handles of any files. The
      // optimistic message's id is the prompt's `messageId`, so the echo
      // replaces the bubble. The server delivers it once the runtime is ready.
      try {
        if (!projectId || !projectSessionId) throw new Error('No project session to send to');
        const result = await createSessionPrompt(projectId, projectSessionId, {
          clientMessageId,
          messageId,
          parts: promptParts(finalText, attachments?.fileParts ?? []),
          overrides: await promptOverrides(options),
          clientSentAtMs: sentAtMs,
        });
        if (result.state === 'failed') throw new Error('Prompt delivery was refused');
        // The inbox holds it: the bubble stays until the delivered echo.
        markOptimisticAccepted(sessionId, messageId);
        useSessionWorkingStore.getState().acceptSendReceipt(projectSessionId, messageId, Date.now());
        log.log('[SessionPage] Prompt accepted');
        // The first send asks for notification permission, once per install.
        void requestPushPermissionOnce();
      } catch (err: any) {
        log.error('[SessionPage] Prompt failed:', err?.message || err);
        markFailed();
        const upgradeGate = getUpgradeGate(err);
        if (upgradeGate) {
          useUpgradeSheetStore.getState().openUpgradeSheet(upgradeGate);
          return;
        }
        const connectorRefusal = connectorRefusalFromError(err);
        if (connectorRefusal) {
          const connector = connectorRefusal.connector;
          if (connector && projectId) {
            requestConnectorConnectRef.current({
              projectId,
              slug: connector.slug,
              label: connector.name,
              fallbackConnectUrl: '',
            });
          } else {
            toast.error(connectorRefusal.message);
          }
          return;
        }
        const status = typeof err?.status === 'number' ? err.status : undefined;
        if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
          toast.error(
            extractSendErrorMessage(err) ||
              (status === 403
                ? "You don't have permission to send messages in this session."
                : status === 404
                  ? 'This session is no longer available.'
                  : "Couldn't send the message."),
          );
        }
      }
    },
    [sessionId, projectId, projectSessionId, isSubThread, isBusy, hasWaitingPrompts, toast, promptOverrides],
  );

  // "Try again" on a failed send: the failed copy leaves the thread and the
  // same text, options and mentions go out again under the same ids.
  const handleRetrySend = useCallback(
    (messageId: string) => {
      const failed = useFailedSendStore.getState().take(sessionId, messageId);
      if (!failed) return;
      const mentions = failed.mentions as TrackedMention[] | undefined;
      if (failed.fileParts?.length) {
        // Re-posts the same upload handles; nothing uploads again.
        void handleSend(
          failed.text,
          failed.options as PromptOptions,
          mentions,
          { fileParts: failed.fileParts, files: failed.localFiles ?? [] },
          failed,
        );
        return;
      }
      void handleSend(failed.text, failed.options as PromptOptions, mentions, undefined, failed);
    },
    [sessionId, handleSend],
  );

  // Back online: each failed send of this thread goes out again once, on its
  // own, under the same ids (the server dedupes on `clientMessageId`). One
  // that fails again stays with "Not sent · Try again".
  const failedSendsRef = useRef(failedSends);
  failedSendsRef.current = failedSends;
  useEffect(() => {
    const stop = subscribeOnlineStatus((isOnline) => {
      if (!isOnline) return;
      for (const messageId of autoRetryableSends(failedSendsRef.current, Date.now())) {
        const failed = useFailedSendStore.getState().bySession[sessionId]?.[messageId];
        if (!failed) continue;
        useFailedSendStore.getState().markFailed(sessionId, messageId, { ...failed, autoRetried: true });
        handleRetrySend(messageId);
      }
    });
    return () => {
      stop?.();
    };
  }, [sessionId, handleRetrySend]);

  const stopWhenReadyRef = useRef<string | null>(null);
  const handleStop = useCallback(async () => {
    setStartingSend(null);
    const failed = (reason: unknown, rollbackSubStatus?: SessionStatus) => {
      log.error('[SessionPage] Abort failed:', reason instanceof Error ? reason.message : reason);
      if (rollbackSubStatus) setLocalSessionStatus(sessionId, rollbackSubStatus);
      // A refused stop (403 `not_turn_prompter`) says who may stop the run.
      toast.error(stopRefusalMessage(reason, t('sessions.stopNotAllowed')) ?? "Couldn't stop. Kortix is still working.");
    };
    try {
      const current = runtimeRef.current;
      if (isSubThread) {
        if (!runtimeReady) return;
        const previousStatus = readSessionStatus(sessionId);
        // A sub-agent's own run: abort that runtime session.
        try {
          await abortRuntimeSession(sessionId);
        } catch (err) {
          failed(err, previousStatus);
        }
        return;
      }
      // Root thread: let `useSessionWorking` / `AbortReceipt` drive optimistic
      // idle rather than fabricating a local idle status. When the runtime is
      // not switched in yet, still hold the server prompt inbox so queued
      // prompts do not launch a turn once the box wakes.
      if (!runtimeReady || !current) {
        if (projectId && projectSessionId) {
          const workingStore = useSessionWorkingStore.getState();
          workingStore.clearSendReceipt(projectSessionId);
          workingStore.noteAbortReceipt(projectSessionId, Date.now());
          await holdSessionPrompts(projectId, projectSessionId, true);
          workingStore.settleAbortReceipt(projectSessionId, Date.now(), 'aborted');
          // The turn itself stops once the runtime is bound (the effect below).
          stopWhenReadyRef.current = projectSessionId;
          void refreshQueue();
        }
        return;
      }
      // The session's turn: the SDK holds the prompt inbox first, so a queued
      // prompt does not start the next turn, then aborts the run.
      const settlement = await current.cancel();
      if (stopSettlementFailed(settlement)) {
        failed(
          settlement.status === 'failed'
            ? settlement.error
            : new Error('Stop request timed out'),
        );
      }
    } catch (err) {
      failed(err);
    }
  }, [runtimeReady, isSubThread, sessionId, projectId, projectSessionId, refreshQueue, toast, t]);
  // A Stop pressed before the runtime was bound: stop the turn it finds running.
  useEffect(() => {
    if (!runtimeReady || !stopWhenReadyRef.current) return;
    const wanted = stopWhenReadyRef.current === projectSessionId;
    stopWhenReadyRef.current = null;
    if (wanted && !isSubThread) void handleStop();
  }, [runtimeReady, projectSessionId, isSubThread, handleStop]);

  const handleQueueSendNow = useCallback(async (promptId: string) => {
    if (!projectId || !projectSessionId) return;
    try {
      await retryQueued(promptId);
    } catch (error) {
      log.error('[SessionPage] Could not prioritize prompt:', error);
      toast.error('Could not send this message now. Try again.');
    }
  }, [projectId, projectSessionId, retryQueued, toast]);

  const handleQueueStopAndSend = useCallback(async (promptId: string) => {
    if (!projectId || !projectSessionId || !interruptQueued) return;
    try {
      await interruptQueued(promptId);
    } catch (error) {
      log.error('[SessionPage] Could not interrupt turn for queued prompt:', error);
      toast.error(stopRefusalMessage(error, t('sessions.stopNotAllowed')) ?? 'Could not stop and send now. Try again.');
    }
  }, [projectId, projectSessionId, interruptQueued, toast, t]);

  // Agent/model/variant config — web's inputs, `@kortix/sdk`'s rules.
  // Agents: the project's own, from the Kortix project config (`threadAgents`,
  // the SDK's `selectableProjectAgents`, #8007) — never the sandbox's `/agent`
  // list, which adds the runtime's built-ins. Ready before the sandbox is.
  const projectDetailQuery = useProjectDetail(projectId ?? null);
  const projectConfig = projectDetailQuery.data?.config;
  const rawAgents = useMemo(
    () => (projectConfig ? threadAgents(projectConfig) : undefined),
    [projectConfig],
  );
  // No roster yet (the project config or the sandbox still loading).
  const agentsLoading = !rawAgents;
  // Web defaults the picker to the agent of the latest assistant turn.
  const latestAgent = useMemo(() => latestAssistantAgent(storeThread?.messages ?? EMPTY_MESSAGES), [storeThread]);
  // The model the session last ran on. With the session's pin it keeps a
  // session set from the CLI, the SDK or Slack on its model (`useResolvedConfig`).
  const lastPromptModel = useMemo(() => latestPromptModel(storeThread?.messages), [storeThread]);
  // Models: the project's list (`useComposerModels`), the same one project home
  // and web show.
  const {
    providers,
    models,
    modelDefaults,
    isLoading: modelsLoading,
    refetchModelCount,
  } = useComposerModels(projectId ?? null);
  // A project that offers no model: Send opens the connect sheet instead of
  // posting (KRTX-251).
  const modelUnavailable = isModelUnavailable({
    loading: modelsLoading,
    modelCount: offeredModelCount(models),
    // The session's agent: the one it was created with, else the project default.
    programAgent: agentRunsProgram(projectConfig, boundAgentName ?? projectConfig?.default_agent),
  });
  const connectSheetRef = useRef<SheetRef>(null);
  const handleConnectModel = useCallback(() => {
    if (projectId) connectSheetRef.current?.open();
  }, [projectId]);
  // The in-chat connector hand-off (COR-158): one `ConnectorAuthSheet`
  // instance, shared by every `ConnectorConnectRow` in the transcript — same
  // "one shared sheet" shape as `connectSheetRef` above.
  const connectorAuthSheetRef = useRef<SheetRef>(null);
  const [connectorHandoffRequest, setConnectorHandoffRequest] =
    useState<ConnectorHandoffRequest | null>(null);
  const requestConnectorConnect = useCallback((request: ConnectorHandoffRequest) => {
    setConnectorHandoffRequest(request);
    connectorAuthSheetRef.current?.open();
  }, []);
  const requestConnectorConnectRef = useRef(requestConnectorConnect);
  requestConnectorConnectRef.current = requestConnectorConnect;
  const connectorHandoffApi = useMemo(
    () => ({ projectId: projectId ?? null, sessionId: projectSessionId ?? null, requestConnect: requestConnectorConnect }),
    [projectId, projectSessionId, requestConnectorConnect],
  );
  // Only a runtime that lists `session.config` is asked for it (the SDK's
  // rule); pi does not, and the project's model defaults cover the composer.
  const { data: config } = useRuntimeConfig();
  // A runtime without slash commands (pi) gets no list: no "/" or "#"
  // suggestions and no AutoContinue, so nothing dispatches to /command (E1).
  const canRunCommands = useRuntimeSupports(sandboxUrl, 'session.commands');
  const canRewind = useRuntimeSupports(sandboxUrl, 'session.rewind');
  const { data: runtimeCommands = EMPTY_COMMANDS } = useRuntimeCommands();
  const commands = canRunCommands ? runtimeCommands : EMPTY_COMMANDS;

  const resolved = useResolvedConfig({
    agents: rawAgents,
    // A root thread runs its project session's saved agent, else the workspace
    // default: never this phone's older pick (KRTX-5912).
    boundAgent: boundAgentName ?? (projectSessionId && !isSubThread ? projectConfig?.default_agent : null),
    latestAgent,
    defaultAgent: projectConfig?.default_agent,
    models,
    providers,
    modelDefaults,
    configModel: config?.model,
    sessionKey: projectSessionId ?? sessionId,
    session: projectSession,
    lastPromptModel,
  });

  // The composer lists only the commands the selected agent may run. The
  // transcript keeps the full list: a past turn may have run any of them.
  const { data: agentRuntimeCommands = EMPTY_COMMANDS } = useRuntimeCommands({ agent: resolved.agent?.name });
  const composerCommands = canRunCommands ? agentRuntimeCommands : EMPTY_COMMANDS;

  // useResolvedConfig returns new arrays, objects, and setters on every
  // render. Stabilize what the composer receives: arrays by content, setters
  // through a ref that always calls the latest resolved config.
  const resolvedRef = useRef(resolved);
  resolvedRef.current = resolved;
  Object.assign((threadConfigs.current[sessionId] ??= {}), { agent: resolved.agent?.name, models: resolved.sessionModels });

  // A prompt the session actions sheet asks this thread to send (Open change
  // request): sent as the composer sends it — at once when idle, with the
  // composer's agent/model/variant; into the queue while the agent works or a
  // question waits.
  // Keyed by the runtime session id (the actions sheet, on the open thread) or by the
  // project session id (Review's Resolve conflicts, sent before this thread
  // has connected, when only that id is known).
  const promptRequest = useSessionPromptRequestStore((s) =>
    s.request && (s.request.sessionId === sessionId || (!!projectSessionId && s.request.sessionId === projectSessionId))
      ? s.request
      : null,
  );
  useEffect(() => {
    if (!promptRequest) return;
    const store = useSessionPromptRequestStore.getState();
    const request = store.take(sessionId) ?? (projectSessionId ? store.take(projectSessionId) : null);
    if (!request) return;
    if (isBusy || hasQuestion) {
      void handleEnqueue(request.text, {}, undefined, 'steer', false).catch(() => {});
      return;
    }
    const { agent, modelKey, variant } = resolvedRef.current;
    const options: PromptOptions = {};
    if (agent?.name) options.agent = agent.name;
    if (modelKey) options.model = modelKey;
    if (variant) options.variant = variant;
    void handleSend(request.text, options);
  }, [promptRequest, sessionId, projectSessionId, isBusy, hasQuestion, handleEnqueue, handleSend]);
  const resolvedAgents = useShallowStableArray(resolved.agents);
  const resolvedVariants = useShallowStableArray(resolved.variants);
  const resolvedModel = resolved.model;
  const resolvedProviderID = resolved.modelKey?.providerID;
  const resolvedModelID = resolved.modelKey?.modelID;
  const resolvedModelKey = useMemo(
    () =>
      resolvedProviderID && resolvedModelID
        ? { providerID: resolvedProviderID, modelID: resolvedModelID }
        : null,
    [resolvedProviderID, resolvedModelID],
  );
  // A root thread's agent is its project session's: a pick switches the
  // session through the server's one contract (KRTX-5912), which every client
  // reads back. A refusal says why and keeps the agent. A sub-agent thread keeps a local pick.
  const handleAgentChange = useCallback((name: string) => {
    if (!projectId || !projectSessionId || isSubThread) {
      resolvedRef.current.setAgent(name);
      return;
    }
    switchAgent(name);
    const config = (threadConfigs.current[sessionId] ??= {});
    config.picked = name;
    // Of two quick picks the last one decides, whichever hears of it first.
    void pendingSwitch()?.then((ran) => { if (ran) config.agent = config.picked; });
  }, [projectId, projectSessionId, sessionId, isSubThread, switchAgent, pendingSwitch]);
  const handleModelChange = useCallback(
    (providerID: string, modelID: string) => resolvedRef.current.setModel(providerID, modelID),
    [],
  );
  const handleVariantSet = useCallback((v: string | null) => resolvedRef.current.setVariant(v), []);
  const handleTextChange = useCallback((t: string) => {
    inputTextRef.current = t;
  }, []);
  // A thread swap mounts a new composer: the old thread's text is not this
  // one's. Reset during render, before the new composer's effects report its text.
  const inputTextSessionRef = useRef(sessionId);
  if (inputTextSessionRef.current !== sessionId) {
    inputTextSessionRef.current = sessionId;
    inputTextRef.current = '';
  }

  // Agent names for mention highlighting in user bubbles
  const agentNames = useMemo(() => resolvedAgents.map((a) => a.name), [resolvedAgents]);

  // Mention click handlers
  const handleSessionMention = useCallback((mentionedSessionId: string) => {
    useTabStore.getState().navigateToSession(mentionedSessionId);
  }, []);

  // A file mention or attachment tile opens the transcript's file preview
  // (`ToolFilePreviewHost`, the Recent files sheet), like a tool row's file.
  const handleFileMention = useOpenSessionFile();

  // ── Edit a sent message ────────────────────────────────────────────────
  // Same mechanism as apps/web `session-chat.tsx` `handleEditSend`: rewind the
  // session to the message (`POST /session/:id/revert`, what the SDK's
  // `useSession().rewind` calls), then send the edited text. The server
  // stages the revert; that send commits it and deletes the reverted messages.
  const [rewindTarget, setRewindTarget] = useState<{ messageId: string; text: string } | null>(null);
  const [editPending, setEditPending] = useState(false);
  const editPendingRef = useRef(false);

  const handleEditStart = useCallback((messageId: string, text: string) => {
    setRewindTarget({ messageId, text });
  }, []);

  const handleEditCancel = useCallback(() => {
    if (editPendingRef.current) return;
    setRewindTarget(null);
  }, []);

  const handleEditSend = useCallback(
    async (messageId: string, text: string, kept: MessageAttachment[] = []) => {
      const current = runtimeRef.current;
      if (!current || !runtimeReady || editPendingRef.current) return;
      editPendingRef.current = true;
      setEditPending(true);
      // Before the rewind: a refused switch leaves the editor open and nothing staged.
      const picked = pendingSwitch();
      if (picked && !(await picked)) {
        editPendingRef.current = false;
        setEditPending(false);
        return;
      }
      try {
        await current.rewind(messageId);
      } catch (err: any) {
        // The editor stays open with the draft, so Send can be tried again.
        log.error('[SessionPage] Rewind failed:', err?.message || err);
        // A runtime without rewind answers in its own words.
        toast.error(unsupportedFeatureMessage(err) ?? "Couldn't edit the message. Try again.");
        editPendingRef.current = false;
        setEditPending(false);
        return;
      }
      // Hide the abandoned messages now; the resend below commits the revert
      // server-side.
      for (const id of rewindHiddenMessageIds(threadRef.current?.messages ?? EMPTY_MESSAGES, messageId)) {
        removeSessionMessage(sessionId, id);
      }
      editPendingRef.current = false;
      setEditPending(false);
      setRewindTarget(null);
      const { agent, modelKey, variant } = resolvedRef.current;
      const options: PromptOptions = {};
      if (agent?.name) options.agent = agent.name;
      if (modelKey) options.model = modelKey;
      if (variant) options.variant = variant;
      // The kept attachments go again: a saved copy as a URL part, a path-only upload as its ref.
      const { fileParts, text: sendText } = editResendAttachments(kept, text);
      await handleSend(sendText, options, undefined, { fileParts, files: [] });
    },
    [runtimeReady, sessionId, handleSend, pendingSwitch, toast],
  );

  // The thread's turns (`sessionLogTurns`): `live` marks the working turn
  // (web `resolveWorkingTurn`), `queued` the prompts the agent has not reached.
  // A turn whose messages did not change keeps its object, so memoized
  // SessionTurn rows skip stream renders; an unchanged list keeps its array.
  const prevTurnsRef = useRef<SessionLogTurn[]>(EMPTY_TURNS);
  // A prompt waiting in the inbox/wake queue (pendingDelivery) is not a model
  // turn: it draws no busy/thinking row until the agent really runs. A turn the
  // server holds whose newest reply is open does run, although the word that
  // the runtime accepted it was lost.
  const working = runtime && !isSubThread ? runtime.working : null;
  const stoppedHere = useSessionWorkingStore((s) => !!projectSessionId && !!s.aborts[projectSessionId]);
  const newestReply = thread?.messages.findLast((message) => message.role === 'assistant');
  const writes = !!working?.serverOpenTurnToken && newestReply?.completed_at === null && !newestReply.error;
  const turnBusy = isBusy && (!working?.pendingDelivery || writes);
  const turns = useMemo(
    () => reuseStableTurns(prevTurnsRef.current, thread ? sessionLogTurns(thread, { busy: turnBusy }) : EMPTY_TURNS),
    [thread, turnBusy],
  );
  // A reply under a later prompt (a follow-up that joined the run) means the
  // session already works: only the last replied turn or a newer one can start.
  const lastRepliedIndex = turns.findLastIndex((turn) => turn.assistant.length > 0);
  // The server may place the send under a new id; its row, then `paired`, names both.
  const placedSend = [...inboxRows, ...sent, ...paired].find((prompt) => prompt.wire_message_id && prompt.wire_message_id === startingSend?.messageId);
  const startupTurn = startingSend?.sessionId === sessionId
    ? turns.find((turn, index) => index >= lastRepliedIndex &&
        (startingSend.messageId ? turn.id === startingSend.messageId || turn.id === placedSend?.message_id : index === 0))
    : undefined;
  const startupPrompt = startupTurn && inboxRows.find((prompt) =>
    prompt.message_id === startupTurn.id || prompt.wire_message_id === startupTurn.id ||
    (!startingSend?.messageId && prompt.client_message_id === `pending:${projectSessionId}`),
  );
  // A startup is over once its turn ended, or once the session worked on it and then went
  // idle. That is final, also with no reply (a Stop on another device): the next turn must
  // not show it again. Any end reason but these two is a delivery that never ran. A prompt
  // the inbox still has to send is not over, and a failed one can be retried.
  const lastEnded = useSessionTurnOutcome(projectId ?? '', projectSessionId ?? '').last_ended;
  // `held`: Stop parked the prompt. The runtime can still take it before the turn ends.
  const startupEnded = startupPrompt?.reason === 'held' || (!!startupTurn && lastEnded?.message_id === startupTurn.id &&
    (lastEnded.end_reason === 'completed' || lastEnded.end_reason === 'failed'));
  const startupWorks = (!!startupPrompt && startupPrompt.state !== 'waiting') || (isBusy && !startupEnded);
  if (working && startingSend?.sessionId === sessionId) {
    if (startupWorks && !startingSend.worked) setStartingSend({ ...startingSend, worked: true });
    else if (!startupWorks && (startingSend.worked || startupEnded)) setStartingSend(null);
  }
  const startingTurnId = startupTurn && isBusy && !stoppedHere && !runtime?.isError &&
    pendingPermissions.length === 0 && pendingQuestions.length === 0 &&
    !startupTurn.error && !startupTurn.assistant.some((reply) => reply.completed_at !== null) && !failedSends[startupTurn.id] &&
    (!startupPrompt || (!startupPrompt.no_reply && !startupPrompt.synthetic &&
      startupPrompt.state !== 'failed' && startupPrompt.state !== 'waiting'))
    ? startupTurn.id : null;
  // A person's agents report back as one unit: the turns of a run fold into the turn that answers it.
  const agentRunLayout = useAgentRunLayout(turns);
  useEffect(() => {
    prevTurnsRef.current = turns;
  }, [turns]);

  // The change requests this session opened, each at the end of the turn that
  // opened it (web `anchorOutcomes`; KRTX-1678). The server filters the Review
  // list to this session's changes (KRTX-2316). Only the agent opens a change
  // mid-session, so the 8 s poll runs only while a turn runs, and one read
  // after the turn ends catches a change opened in its last step.
  const reviewQuery = useMemo(
    () => ({ sessionId: projectSessionId, kind: 'change' as const, limit: SESSION_CHANGES_LIMIT }),
    [projectSessionId],
  );
  const { data: reviewItems } = useReviewItems(projectId ?? null, {
    query: reviewQuery,
    enabled: Boolean(projectSessionId),
    poll: isBusy,
  });
  const queryClient = useQueryClient();
  const reviewWasBusyRef = useRef(isBusy);
  useEffect(() => {
    const wasBusy = reviewWasBusyRef.current;
    reviewWasBusyRef.current = isBusy;
    if (!wasBusy || isBusy || !projectSessionId) return;
    // Bound to this thread's key: a swap to another thread does not move it.
    // A read already in flight began before the turn ended, so it is awaited
    // (not joined as the final read) and one more read follows it.
    const filters = { queryKey: reviewKeys.pages(projectId ?? null, reviewQuery), exact: true };
    const inFlight = queryClient.isFetching(filters) > 0;
    void queryClient
      .refetchQueries(filters, { cancelRefetch: false })
      .then(() => (inFlight ? queryClient.refetchQueries(filters, { cancelRefetch: false }) : undefined));
  }, [isBusy, projectId, projectSessionId, queryClient, reviewQuery]);
  const sessionChanges = useMemo(
    () => sessionChangeRequests(reviewItems, projectSessionId),
    [reviewItems, projectSessionId],
  );
  // `turns` changes on every stream delta, its prompts only when a turn is
  // added: what reads the prompts alone stays still while a reply streams.
  const prompts = useShallowStableArray(useMemo(() => turns.map((turn) => turn.user), [turns]));
  const changesByTurn = useMemo(() => {
    if (sessionChanges.length === 0) return NO_TURN_CHANGES;
    const starts = prompts.map((prompt) => {
      const created = recordTimeMs(prompt.created_at) ?? 0;
      // A message with no `time.created` reads 0: no start, skipped.
      return { key: prompt.message_id, startedAt: created > 0 ? created : null };
    });
    return anchorChangeRequests(sessionChanges, starts);
  }, [sessionChanges, prompts]);
  const changeSheetsRef = useRef<SessionChangeRequestSheetsRef>(null);
  // A run's anchor draws its members' change requests too (KRTX-4732).
  const changeRequestsOf = useCallback((turnId: string) => changesByTurn.get(turnId), [changesByTurn]);
  const openChangeRequest = useCallback((id: string) => changeSheetsRef.current?.openRequest(id), []);
  const openChangeRequests = useCallback(() => changeSheetsRef.current?.open(), []);
  // Who can open this session, and who wrote each prompt. A new prompt with
  // no recorded author yet makes the authors hook ask once more.
  const participants = useSessionParticipants(projectId, projectSessionId).data;
  // From `prompts`, not `turns`: a new array here would re-sort wanted author
  // ids every 64 ms and remake `renderItem` per delta.
  const userMessageIds = useMemo(
    () => (prompts.length ? prompts.map((prompt) => prompt.message_id) : EMPTY_IDS),
    [prompts],
  );
  const queuedAuthorIdsKey = queuedMessages
    .map((prompt) => (prompt.wire_message_id ? `${prompt.message_id}\n${prompt.wire_message_id}` : prompt.message_id))
    .join('\n');
  // Every user message and queued prompt on screen wants an author.
  const wantedAuthorIds = useMemo(
    () => [
      ...userMessageIds,
      ...(queuedAuthorIdsKey ? queuedAuthorIdsKey.split('\n') : EMPTY_IDS),
    ],
    [userMessageIds, queuedAuthorIdsKey],
  );
  // `isBusy`: a turn's end reads the authors again, for who stopped it.
  const messageAuthors = useSessionMessageAuthors(projectId, projectSessionId, wantedAuthorIds, isBusy).data;
  const viewerId = participants?.participants.find((person) => person.is_viewer)?.user_id;
  // The signed-in user: the participants list holds at most 20 people.
  const authUser = useAuthContext().user;
  const signedInUserId = authUser?.id;
  // The viewer's own avatar: it stands in above a message this device sent
  // until the server records its author, so the bubble does not move.
  const viewerPerson = useMemo((): AvatarPerson | null => {
    if (!authUser) return null;
    const meta = authUser.user_metadata ?? {};
    const name = meta.full_name ?? meta.name;
    return {
      name: typeof name === 'string' ? name : '',
      email: authUser.email ?? null,
      avatar_url: typeof meta.avatar_url === 'string' ? meta.avatar_url : null,
    };
  }, [authUser]);
  // The sender of a message, built once per message while the authors and the
  // participants stay the same: the same object each render keeps the memoized
  // rows from rendering again.
  // A solo session draws no faces (Jay, 2026-12-21): an avatar above every
  // prompt only tells people apart once the session is shared AND two or more
  // different people have written in it. A private session never shows one.
  const sharedSession = useMemo(
    () => participantStack(participants, 1) != null && hasMultipleMemberAuthors(messageAuthors),
    [participants, messageAuthors],
  );
  const senderOf = useMemo(() => {
    const cache = new Map<string, AvatarPerson | null>();
    return (messageId: string) => {
      if (!sharedSession) return null;
      if (!cache.has(messageId)) {
        const recorded = messageAvatarPerson(messageAuthors, messageId);
        cache.set(messageId, recorded ?? (sentHereIds.current.has(messageId) ? viewerPerson : null));
      }
      return cache.get(messageId) ?? null;
    };
  }, [messageAuthors, viewerPerson, sharedSession]);
  // The Kortix session that sent a message (a coordinator, a spawn), same
  // memo rule as `senderOf`.
  const sessionAuthorOf = useMemo(() => {
    const cache = new Map<string, ReturnType<typeof messageSessionAuthor>>();
    return (messageId: string) => {
      if (!cache.has(messageId)) cache.set(messageId, messageSessionAuthor(messageAuthors, userMessageIds, messageId));
      return cache.get(messageId) ?? null;
    };
  }, [messageAuthors, userMessageIds]);
  // The member who stopped a turn, when not the viewer: "Stopped by {name}".
  const stoppedByOf = useCallback(
    (messageId: string) => turnStoppedBy(messageAuthors, signedInUserId, messageId),
    [messageAuthors, signedInUserId],
  );
  // A queued prompt is keyed by its own message id, or by the wire id it was
  // re-minted under; either finds its author.
  const queuedSender = useCallback(
    (prompt: SessionPrompt) =>
      senderOf(prompt.message_id) ??
      (prompt.wire_message_id ? senderOf(prompt.wire_message_id) : null) ??
      (sharedSession && signedInUserId && prompt.author_user_id === signedInUserId ? viewerPerson : null),
    [senderOf, sharedSession, signedInUserId, viewerPerson],
  );
  // A queued prompt runs as its author: only they send it now, and they or a
  // session manager remove it. The API answers 403 to anyone else. The
  // participants list puts the session's owner first; a project manager who is
  // not the owner keeps only their own rows here (the web offers them Remove).
  const managesSession = participants?.participants[0]?.is_viewer === true;
  const queuedActions = useCallback(
    (prompt: SessionPrompt) => sessionPromptActions(prompt, { userId: viewerId, managesSession }),
    [viewerId, managesSession],
  );
  // The last turn as displayed. Turns are sorted for display, and store order
  // can differ, so the spacer and pending questions follow this id.
  const lastTurnId = turns.length > 0 ? turns[turns.length - 1].id : undefined;
  const isFreshSession = turns.length === 0;
  // User messages a Stop stranded before a step ran under them (web: `interruptedTurnIds`).
  // Stable by content: `turns` changes on every stream delta, and a new Set
  // would re-render every row.
  const interruptedIdList = useShallowStableArray(
    useMemo(() => [...interruptedTurnIds(turns, isBusy)], [turns, isBusy]),
  );
  const interruptedIds = useMemo(() => new Set(interruptedIdList), [interruptedIdList]);
  // Web refuses a rewind while the runtime is busy or prompts are still queued.
  // A runtime without rewind (pi) never offers Edit, and a sub-agent's thread
  // does not either: a rewind belongs to the session's own conversation.
  const rewindDisabled =
    !canRewind || isSubThread || isBusy || queuedMessages.length > 0 || editPending || !runtimeReady;
  // A thread with no turns yet is loading, not empty: a spinner, then Try
  // again if nothing answers (`transcriptPlaceholder`). The hero is only for
  // a read that answered with nothing.
  const [transcriptWaitedOut, setTranscriptWaitedOut] = useState(false);
  // Each Try again starts a new wait.
  const [transcriptAttempt, setTranscriptAttempt] = useState(0);
  useEffect(() => {
    if (!isFreshSession) return;
    setTranscriptWaitedOut(false);
    const timer = setTimeout(() => setTranscriptWaitedOut(true), TRANSCRIPT_LOAD_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [isFreshSession, sessionId, transcriptAttempt]);
  // A sub-agent's thread keeps its previous behaviour: the SDK exposes no
  // load state for a child log page, so it cannot tell loading from empty.
  const placeholder = isSubThread ? 'none' : transcriptPlaceholder({
    turnCount: turns.length,
    logAnswered: onLog,
    runtimeAnswered: !sync.isLoading,
    freshness: sync.freshness,
    waitedMs: transcriptWaitedOut ? TRANSCRIPT_LOAD_TIMEOUT_MS : 0,
  });
  const retryTranscriptLoad = useCallback(() => {
    haptics.tap();
    setTranscriptAttempt((attempt) => attempt + 1);
    retryTranscript();
    // `visible` re-reads the saved session log the thread draws from.
    notifyHostSignal('visible');
  }, [retryTranscript]);
  const showFreshHero =
    isFreshSession && placeholder === 'none' && !hasQuestion && queuedMessages.length === 0 && !isBusy;
  const reduceMotion = useReduceMotion();
  const heroOpacity = useRef(new Animated.Value(showFreshHero ? 1 : 0)).current;
  // The hero stays mounted only while it shows or fades out: its logo shader
  // and tilt sensor run while mounted, even at opacity 0.
  const [heroMounted, setHeroMounted] = useState<boolean>(showFreshHero);
  useLayoutEffect(() => {
    if (showFreshHero && !heroMounted) setHeroMounted(true);
  }, [showFreshHero, heroMounted]);

  useEffect(() => {
    Animated.timing(heroOpacity, {
      toValue: showFreshHero ? 1 : 0,
      duration: reduceMotion ? 0 : HERO_FADE_MS,
      useNativeDriver: true,
    }).start(({ finished }) => {
      // An interrupted fade-out (the hero shows again) keeps it mounted.
      if (finished && !showFreshHero) setHeroMounted(false);
    });
  }, [showFreshHero, heroOpacity, reduceMotion]);

  // ── Transcript scroll physics ──────────────────────────────────────────
  // A port of apps/web `use-auto-scroll.ts`. The decisions are pure and tested
  // in `lib/session/auto-scroll.ts`; this block only feeds them geometry and
  // applies the result to the FlatList.
  //
  // End = the laid-out transcript plus measured composer clearance.
  // THE RULE — follow: while on, every layout change puts the list at the end.
  //   Off: a drag; a foreign scroll away from the end (iOS status-bar tap); a
  //   touch on an idle thread (so a card the reader expands opens in place).
  //   On: coming to rest at the end; momentum arriving at the end; a send; the
  //   scroll-to-bottom button; a new turn while the thread was effectively at
  //   its end.
  // THE MOTION — a send moves the list in ONE animated
  //   scroll (≤ GLIDE_MAX_MS), re-aimed if the end moves in flight.
  const followRef = useRef(true);
  const draggingRef = useRef(false);
  // Finger currently down on the list: pauses streaming `settle()` between
  // `ACTION_DOWN` and exceeding touchSlop so content never slides out from
  // under a starting drag.
  const touchingRef = useRef(false);
  // True once the reader scrolled upward since drag start without moving back
  // down: prevents an Android keyboard-dismiss `endPaddingStyle` shrink clamp
  // from falsely re-latching `follow` at rest.
  const dragMovedUpRef = useRef(false);
  // True while follow was released only by a touch on the idle thread (no
  // drag since). A new turn not sent by the reader then still scrolls into view.
  const releasedByTouchRef = useRef(false);
  // Whether the last user scroll came to rest at the end.
  const settledAtEndRef = useRef(false);

  // Scroll events inside this window are our own writes, not reader intent.
  const ownScrollUntilRef = useRef(0);
  const markOwnScroll = useCallback((durationMs: number) => {
    ownScrollUntilRef.current = Math.max(ownScrollUntilRef.current, Date.now() + durationMs);
  }, []);
  const isOwnScroll = useCallback(() => Date.now() < ownScrollUntilRef.current, []);

  // Geometry. Heights come from layout events; the offset from scroll events.
  const viewportHeightRef = useRef(0);
  const contentHeightRef = useRef(0);
  const scrollGeometryRef = useRef({ contentHeight: 0, viewportHeight: 0 });
  // iOS (KRTX-4899): the native scroll extent (scroll events' `contentSize`)
  // can end short of the laid-out content (`onContentSizeChange`). The list
  // then rests with the newest answer's tail under the composer, and a swipe
  // to it springs back. The gap pads the list's native bottom inset until the
  // native extent catches up.
  const [extentInset, setExtentInset] = useState(0);
  const extentInsetRef = useRef(0);
  const extentContentInset = useMemo(() => ({ bottom: extentInset }), [extentInset]);
  const glideRef = useRef<{
    target: number;
    quiet: ReturnType<typeof setTimeout> | null;
    cap: ReturnType<typeof setTimeout>;
  } | null>(null);
  const sendGlideUntilRef = useRef(0);

  // The ↓ button's visibility lives in a shared value, not React state: a
  // flip used to re-render this whole page from a scroll event. The button
  // animates from it on the UI thread and re-renders only itself.
  const scrollButtonVisible = useSharedValue(0);
  const showScrollButtonRef = useRef(false);
  const setScrollButton = useCallback(
    (visible: boolean) => {
      if (showScrollButtonRef.current === visible) return;
      showScrollButtonRef.current = visible;
      scrollButtonVisible.value = visible ? 1 : 0;
    },
    [scrollButtonVisible],
  );

  const reduceMotionRef = useRef(reduceMotion);
  reduceMotionRef.current = reduceMotion;

  // The working turn (`live`) and the prompts the agent has not reached yet
  // (`queued`), while the session works. Only the working turn reads the
  // session status.
  // The row that draws the working turn: a report hosted on a person's prompt draws there (KRTX-5377).
  const liveTurnId = turns.find((turn) => turn.live)?.id ?? null;
  const workingTurnId = liveTurnId ? (agentRunLayout.anchorOf.get(liveTurnId) ?? liveTurnId) : null;
  // Stable by content, so rows do not re-render on every stream delta.
  const pendingTurnIdList = useShallowStableArray(
    useMemo(() => (isBusy ? turns.filter((turn) => turn.queued).map((turn) => turn.id) : EMPTY_IDS), [isBusy, turns]),
  );
  const pendingTurnIds = useMemo(() => new Set(pendingTurnIdList), [pendingTurnIdList]);
  // Web `suppressWorkingTurnBusy` / `someTurnDrawsBusyRow`: when no turn draws
  // the busy row, the transcript end draws it.
  const suppressWorkingBusy = useMemo(() => findSuppressWorkingTurnBusy(turns), [turns]);
  const showTranscriptBusyRow = transcriptBusyRowVisible({
    isBusy: turnBusy,
    workingTurnId,
    suppressWorkingTurnBusy: suppressWorkingBusy,
  });
  // Web `hasCompactionTurn` / `lastCompactionTurnIndex`: a real compaction turn
  // replaces the optimistic marker; failed attempts before the last compaction
  // turn render nothing.
  const lastCompactionTurnIndex = useMemo(() => findLastCompactionTurnIndex(turns), [turns]);
  const hasCompactionTurn = lastCompactionTurnIndex >= 0;

  // Web `TurnViewport` spacing: mt-12 between turns, mt-3 between back-to-back
  // pending turns while the session works.
  const turnGapAt = useCallback(
    (list: readonly SessionLogTurn[], index: number) =>
      turnTopGap({
        index,
        working: turnBusy,
        pending: pendingTurnIds.has(list[index].id),
        previousPending: index > 0 && pendingTurnIds.has(list[index - 1].id),
      }),
    [turnBusy, pendingTurnIds],
  );

  // Read by the layout callbacks, which must not re-create on every delta.
  const turnsRef = useRef(turns);
  turnsRef.current = turns;

  const settledEnd = useCallback(
    () => scrollEnd(contentHeightRef.current, viewportHeightRef.current),
    [],
  );

  const updateScrollButton = useCallback(
    (distance: number) => {
      setScrollButton(
        chevronVisible({ following: followRef.current, distanceFromEnd: distance }),
      );
    },
    [setScrollButton],
  );

  // Native position hold (`MAINTAIN_FIRST_VISIBLE`): on while the reader is
  // away from the end.
  const [holdPosition, setHoldPosition] = useState(false);

  const setFollow = useCallback(
    (next: boolean) => {
      followRef.current = next;
      if (next) {
        releasedByTouchRef.current = false;
        setScrollButton(false);
      }
      // On before the first older turns join: Android picks what it holds from the
      // update before, so a hold that came with them held nothing.
      setHoldPosition(!next);
    },
    [setScrollButton],
  );

  followIfCoveredRef.current = (previousCover, nextCover) => {
    if (followRef.current) return;
    const follows = followsAgainWhenCovered({
      dragging: draggingRef.current,
      laidOut: contentHeightRef.current > 0 && viewportHeightRef.current > 0,
      previousCover,
      nextCover,
      distanceFromEnd: settledEnd() - currentOffsetRef.current,
    });
    if (follows) setFollow(true);
  };

  /** Compare the native extent of a scroll event with the layout (iOS). */
  const checkExtent = useCallback((nativeHeight: number) => {
    if (Platform.OS !== 'ios') return;
    const next = extentShortfall({ laidOutHeight: contentHeightRef.current, nativeHeight });
    if (next === extentInsetRef.current) return;
    extentInsetRef.current = next;
    setExtentInset(next);
  }, []);
  // Once the inset is on screen, a following list moves to the laid-out end.
  useEffect(() => {
    if (extentInset > 0) scheduleSettle();
  }, [extentInset, scheduleSettle]);

  // A taller or shorter composer moves the end padding: settle once, like any layout change.
  // The composer opens and folds over many frames, with a layout event for
  // each. The thread takes the height once it rests, not on every frame: a new
  // height renders this whole page. The first height applies at once.
  const composerRestTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const composerMeasuredRef = useRef(false);
  const composerRestHeightRef = useRef(0);
  const handleComposerAreaLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const height = Math.round(e.nativeEvent.layout.height);
      const apply = () => {
        composerRestTimerRef.current = null;
        followIfCoveredRef.current(composerRestHeightRef.current, height);
        composerRestHeightRef.current = height;
        lastComposerHeight = height;
        setComposerHeight((prev) => (prev === height ? prev : height));
        scheduleSettle();
      };
      if (composerRestTimerRef.current) clearTimeout(composerRestTimerRef.current);
      if (composerMeasuredRef.current) {
        composerRestTimerRef.current = setTimeout(apply, COMPOSER_REST_MS);
      } else {
        composerMeasuredRef.current = true;
        apply();
      }
    },
    [scheduleSettle],
  );

  const cancelGlide = useCallback(() => {
    const glide = glideRef.current;
    if (!glide) return;
    if (glide.quiet) clearTimeout(glide.quiet);
    clearTimeout(glide.cap);
    glideRef.current = null;
    // The glide's own-scroll window was sized for its cap; give it back.
    ownScrollUntilRef.current = Date.now() + OWN_SCROLL_MS;
  }, []);

  /** The glide landed: one settle for whatever changed meanwhile. */
  const endGlide = useCallback(() => {
    if (!glideRef.current) return;
    cancelGlide();
    scheduleSettle();
  }, [cancelGlide, scheduleSettle]);

  /** Start a glide to `target`, or re-aim the one in flight (it keeps its cap). */
  const glideTo = useCallback(
    (target: number) => {
      const inFlight = glideRef.current;
      if (Math.abs(currentOffsetRef.current - target) <= 1) {
        if (inFlight) endGlide();
        return;
      }
      if (inFlight?.quiet) clearTimeout(inFlight.quiet);
      glideRef.current = {
        target,
        quiet: null,
        cap: inFlight ? inFlight.cap : setTimeout(endGlide, GLIDE_MAX_MS),
      };
      markOwnScroll(GLIDE_MAX_MS + OWN_SCROLL_MS);
      flatListRef.current?.scrollToOffset({ offset: target, animated: true });
    },
    [endGlide, markOwnScroll],
  );

  /** Follow: after any layout change, a following list is at the end. */
  const settle = useCallback(() => {
    if (!followRef.current || touchingRef.current || draggingRef.current || viewportHeightRef.current <= 0) return;
    const glideArmed = Date.now() < sendGlideUntilRef.current;
    const end = settledEnd();
    const motion = settleMotion({
      distance: Math.abs(currentOffsetRef.current - end),
      end,
      glideArmed,
      glideTarget: glideRef.current?.target ?? null,
      reduceMotion: reduceMotionRef.current,
    });
    if (motion === 'none' || motion === 'wait') return;
    // The armed glide is spent by the first move it could shape.
    sendGlideUntilRef.current = 0;
    if (motion === 'glide') {
      glideTo(end);
      return;
    }
    markOwnScroll(OWN_SCROLL_MS);
    flatListRef.current?.scrollToOffset({ offset: end, animated: false });
  }, [settledEnd, glideTo, markOwnScroll]);
  settleRef.current = settle;

  useEffect(
    () => () => {
      if (settleFrameRef.current !== null) cancelAnimationFrame(settleFrameRef.current);
      if (composerRestTimerRef.current) clearTimeout(composerRestTimerRef.current);
      cancelGlide();
    },
    [cancelGlide],
  );

  /** Follow from here and go to the end without animation (thread open, a command). */
  const stickToEnd = useCallback(() => {
    draggingRef.current = false;
    touchingRef.current = false;
    dragMovedUpRef.current = false;
    setFollow(true);
    cancelGlide();
    scheduleSettle();
  }, [setFollow, cancelGlide, scheduleSettle]);

  /** The scroll-to-bottom button: glide to the end and follow from here. */
  const jumpToEnd = useCallback(() => {
    draggingRef.current = false;
    touchingRef.current = false;
    dragMovedUpRef.current = false;
    setFollow(nextFollow(followRef.current, { type: 'jump-to-end' }));
    const end = settledEnd();
    if (reduceMotionRef.current) {
      cancelGlide();
      markOwnScroll(OWN_SCROLL_MS);
      flatListRef.current?.scrollToOffset({ offset: end, animated: false });
      return;
    }
    glideTo(end);
  }, [setFollow, settledEnd, cancelGlide, markOwnScroll, glideTo]);

  // When turns appear:
  // - a turn the reader just sent glides into view in one motion;
  // - an opened session follows its end, unless a saved offset is restored;
  // - any other new turn (another client, a trigger) is followed when the
  //   thread was effectively at its end.
  // Later growth is followed by `settle` itself.
  const prevTurnCount = useRef(turns.length);
  /** The place a reopened thread goes back to, until its rows settled. */
  const restoreRef = useRef<{ fromEnd: number; until: number } | null>(null);
  const restoreTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (restoreTimerRef.current) clearTimeout(restoreTimerRef.current);
    },
    [],
  );
  const restorePlaceRef = useRef(noopRestore);
  const openedSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    const grew = turns.length > prevTurnCount.current;
    prevTurnCount.current = turns.length;
    if (turns.length === 0) return;
    const firstOpen = openedSessionIdRef.current !== sessionId;
    openedSessionIdRef.current = sessionId;

    if (grew && userSentRef.current) {
      userSentRef.current = false;
      draggingRef.current = false;
      touchingRef.current = false;
      dragMovedUpRef.current = false;
      setFollow(nextFollow(followRef.current, { type: 'send' }));
      sendGlideUntilRef.current = Date.now() + SEND_GLIDE_ARM_MS;
      scheduleSettle();
      return;
    }

    if (firstOpen) {
      releasedByTouchRef.current = false;
      settledAtEndRef.current = false;
      setHoldPosition(false);
      cancelGlide();
      const fromEnd = openFromEnd(sessionId, turnsRef.current);
      restoreRef.current = fromEnd > 0 ? { fromEnd, until: Date.now() + RESTORE_MS } : null;
      if (restoreTimerRef.current) clearTimeout(restoreTimerRef.current);
      restoreTimerRef.current = null;
      if (fromEnd > 0) {
        followRef.current = false;
        restoreTimerRef.current = setTimeout(() => {
          restoreTimerRef.current = null;
          restoreRef.current = null;
          setHoldPosition(!followRef.current);
        }, RESTORE_MS);
        restorePlaceRef.current();
        return;
      }
      stickToEnd();
      return;
    }

    if (
      !followRef.current &&
      shouldFollowNewTurn({
        grew,
        releasedByTouch: releasedByTouchRef.current,
        settledNearEnd: settledAtEndRef.current,
      })
    ) {
      stickToEnd();
    }
  }, [turns.length, sessionId, setFollow, scheduleSettle, cancelGlide, stickToEnd]);

  // Find in chat (`components/session/find-in-chat.tsx`).
  const finding = useFindInChat((state) => state.sessionId === sessionId);

  // A thread left open for days, or read far back, holds every message it
  // showed. Once the reader is back at the end, the old ones leave memory;
  // "Show earlier messages" reads them again. In the background no one sees
  // the list shrink, so it shrinks further there.
  const { trim } = logOlder;
  const messageCount = thread?.messages.length ?? 0;
  const trimThread = useCallback(
    (limit: number) => {
      if (!onLog || finding || messageCount <= limit) return;
      if (!followRef.current || touchingRef.current || draggingRef.current || glideRef.current) return;
      trim(THREAD_KEEP_MESSAGES);
    },
    [onLog, finding, messageCount, trim],
  );
  useEffect(() => trimThread(THREAD_TRIM_MESSAGES), [trimThread]);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background') trimThread(THREAD_KEEP_MESSAGES * 2);
    });
    return () => subscription.remove();
  }, [trimThread]);
  const findFailureRef = useRef<((failure: ScrollToIndexFailure) => boolean) | null>(null);
  const handleScrollToIndexFailed = useCallback((failure: ScrollToIndexFailure) => {
    if (!findFailureRef.current?.(failure)) stickToEnd();
  }, [stickToEnd]);
  const releaseForFind = useCallback(() => {
    setFollow(false);
    cancelGlide();
    markOwnScroll(OWN_SCROLL_MS);
  }, [setFollow, cancelGlide, markOwnScroll]);

  // A reopened thread stands where the reader left it (`lib/session/reading-place.ts`),
  // and keeps that place while its rows settle to their height. A touch ends it.
  restorePlaceRef.current = () => {
    const place = restoreRef.current;
    if (!place || contentHeightRef.current <= 0 || viewportHeightRef.current <= 0) return;
    if (followRef.current || touchingRef.current || draggingRef.current || Date.now() > place.until) {
      restoreRef.current = null;
      return;
    }
    const offset = placeOffset(place.fromEnd, contentHeightRef.current, viewportHeightRef.current);
    markOwnScroll(OWN_SCROLL_MS);
    flatListRef.current?.scrollToOffset({ offset, animated: false });
  };

  // Save the reader's place when a scroll settles and when leaving the session. A
  // thread left while following its end saves none, so it reopens at its end.
  const lastTurnIdRef = useRef<string | undefined>(undefined);
  const persistPlace = useCallback(
    (targetSessionId: string) => {
      const lastTurnId = lastTurnIdRef.current;
      if (!lastTurnId) return;
      if (followRef.current) return saveReadingPlace(targetSessionId, null);
      if (isOwnScroll() || restoreRef.current) return;
      saveReadingPlace(targetSessionId, { fromEnd: Math.round(settledEnd() - currentOffsetRef.current), lastTurnId });
    },
    [isOwnScroll, settledEnd],
  );
  useEffect(() => {
    currentOffsetRef.current = 0;
    return () => {
      persistPlace(sessionId);
      restoreRef.current = null;
    };
  }, [sessionId, persistPlace]);
  // After the effect above: leaving a session saves its own last turn, not the next one's.
  useEffect(() => {
    lastTurnIdRef.current = lastTurnId;
  }, [lastTurnId]);

  /** A user scroll came to rest: at the end, follow resumes. */
  const handleScrollRest = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      // On Android, cancelling a programmatic glide mid-drag can emit
      // `onMomentumScrollEnd` while the finger is still dragging: ignore it.
      if (draggingRef.current) return;
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      const offset = Math.max(0, contentOffset.y || 0);
      currentOffsetRef.current = offset;
      checkExtent(contentSize.height);
      const distance = distanceFromEnd({
        offset,
        contentHeight: contentSize.height + extentInsetRef.current,
        viewportHeight: layoutMeasurement.height,
      });
      const draggedAwayFromEnd = dragMovedUpRef.current;
      dragMovedUpRef.current = false;
      if (!isOwnScroll()) settledAtEndRef.current = !draggedAwayFromEnd && isAtEnd(distance);
      const next = nextFollow(followRef.current, {
        type: 'rest',
        distanceFromEnd: distance,
        draggedAwayFromEnd,
      });
      if (next !== followRef.current) setFollow(next);
      updateScrollButton(distance);
      persistPlace(sessionId);
    },
    [sessionId, persistPlace, isOwnScroll, setFollow, updateScrollButton, checkExtent],
  );

  const handleScrollEndDrag = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      draggingRef.current = false;
      const offset = Math.max(0, event.nativeEvent.contentOffset.y || 0);
      currentOffsetRef.current = offset;
      // iOS only: where the scroll comes to rest after finger lift.
      const target = event.nativeEvent.targetContentOffset;
      if (
        waitForMomentumEnd({
          platform: Platform.OS,
          offset,
          velocityY: event.nativeEvent.velocity?.y ?? 0,
          targetOffsetY: target ? Math.max(0, target.y || 0) : undefined,
        })
      ) {
        return; // onMomentumScrollEnd decides.
      }
      handleScrollRest(event);
    },
    [handleScrollRest],
  );

  const handleMomentumScrollEnd = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      // Android cancels the fling animator on touch intercept and synchronously
      // emits `onMomentumScrollEnd` mid-drag; ignore while dragging.
      if (draggingRef.current) return;
      // iOS reports the end of our own animated scroll here too.
      if (glideRef.current) {
        endGlide();
        return;
      }
      handleScrollRest(event);
    },
    [endGlide, handleScrollRest],
  );

  // Reader intent: follow off, any glide or armed glide dropped, and no turn
  // that arrives before the next rest at the end pulls the reader back to it.
  const leaveEnd = useCallback(() => {
    setFollow(nextFollow(followRef.current, { type: 'drag-begin' }));
    releasedByTouchRef.current = false;
    settledAtEndRef.current = false;
    sendGlideUntilRef.current = 0;
    cancelGlide();
  }, [setFollow, cancelGlide]);

  const handleScrollBeginDrag = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      currentOffsetRef.current = Math.max(0, event.nativeEvent.contentOffset.y || 0);
      draggingRef.current = true;
      dragMovedUpRef.current = false;
      leaveEnd();
      ownScrollUntilRef.current = 0;
    },
    [leaveEnd],
  );

  // A touch pauses streaming `settle()` immediately so content does not slide
  // under a starting drag before touchSlop is crossed. On an idle thread it
  // also releases follow, so a card the reader expands opens in place.
  const handleListTouchStart = useCallback(() => {
    touchingRef.current = true;
    if (followRef.current && shouldReleaseStickOnTouch({ isBusy })) {
      followRef.current = false;
      releasedByTouchRef.current = true;
    }
  }, [isBusy]);

  const handleListTouchEnd = useCallback(() => {
    touchingRef.current = false;
    if (followRef.current && !draggingRef.current) {
      scheduleSettle();
    }
  }, [scheduleSettle]);

  // The newest turns first; older loaded ones join above near the top. Find in
  // chat needs every turn's place, so it holds all of them.
  const { listTurns, hiddenCount, reveal: revealOlderTurns, keyOf } = useTailTurns({
    turns,
    sessionId,
    showAll: finding,
    geometry: () => ({
      // Nothing laid out yet: not near anything.
      viewportHeight: contentHeightRef.current > 0 ? viewportHeightRef.current : 0,
      // A list that follows its end, or goes back to a place, has not scrolled yet when its height changes.
      above: followRef.current || restoreRef.current
        ? settledEnd() - (restoreRef.current?.fromEnd ?? 0)
        : currentOffsetRef.current,
    }),
    onReveal: () => {
      // A saved place above the loaded turns keeps the list at its top until they
      // join. Held as well, the list would wait for a scroll that never comes and
      // draw the rows of another place.
      setHoldPosition(!(restoreRef.current && currentOffsetRef.current <= 0));
      markOwnScroll(OWN_SCROLL_MS);
    },
    onRevealed: () => {
      if (followRef.current) setHoldPosition(false);
    },
  });

  const handleListScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      const offset = Math.max(0, contentOffset.y || 0);
      const prevOffset = currentOffsetRef.current;
      currentOffsetRef.current = offset;
      revealOlderTurns();
      const last = scrollGeometryRef.current;
      const geometryChanged =
        contentSize.height !== last.contentHeight || layoutMeasurement.height !== last.viewportHeight;
      last.contentHeight = contentSize.height;
      last.viewportHeight = layoutMeasurement.height;
      // At the native end with no finger down: is that the laid-out end too?
      const nativeDistance = distanceFromEnd({
        offset,
        contentHeight: contentSize.height,
        viewportHeight: layoutMeasurement.height,
      });
      if (!draggingRef.current && (extentInsetRef.current > 0 || isAtEnd(nativeDistance))) {
        checkExtent(contentSize.height);
      }
      const distance = nativeDistance + extentInsetRef.current;
      const ours = isOwnScroll();
      const movingTowardEnd = movedTowardEnd(prevOffset, offset);
      if (!ours && !geometryChanged) {
        if (offset < prevOffset - 0.5) dragMovedUpRef.current = true;
        else if (movingTowardEnd) dragMovedUpRef.current = false;
      }

      const wasFollowing = followRef.current;
      const next = nextFollow(wasFollowing, {
        type: 'scroll',
        ours,
        geometryChanged,
        movedTowardEnd: movingTowardEnd,
        dragging: draggingRef.current,
        distanceFromEnd: distance,
      });
      if (next !== wasFollowing) {
        setFollow(next);
        if (!next) {
          releasedByTouchRef.current = false;
          settledAtEndRef.current = false;
        }
      }
      updateScrollButton(distance);

      // A glide lands when it reaches its target or its events go quiet.
      const glide = glideRef.current;
      if (glide) {
        if (Math.abs(offset - glide.target) <= 1) {
          endGlide();
        } else {
          if (glide.quiet) clearTimeout(glide.quiet);
          glide.quiet = setTimeout(endGlide, GLIDE_QUIET_MS);
        }
      }
    },
    [isOwnScroll, setFollow, updateScrollButton, endGlide, checkExtent, revealOlderTurns],
  );

  const handleContentSizeChange = useCallback(
    (_width: number, height: number) => {
      contentHeightRef.current = height;
      restorePlaceRef.current();
      revealOlderTurns();
      // A reader resting a little above the end sees no scroll event when
      // the thread grows under them: the chevron is judged here too.
      if (!followRef.current && viewportHeightRef.current > 0) {
        updateScrollButton(
          distanceFromEnd({
            offset: currentOffsetRef.current,
            contentHeight: height + extentInsetRef.current,
            viewportHeight: viewportHeightRef.current,
          }),
        );
      }
      scheduleSettle();
    },
    [scheduleSettle, updateScrollButton, revealOlderTurns],
  );

  // The viewport shrinks when the keyboard opens.
  const handleListLayout = useCallback(
    (e: LayoutChangeEvent) => {
      viewportHeightRef.current = e.nativeEvent.layout.height;
      restorePlaceRef.current();
      revealOlderTurns();
      scheduleSettle();
    },
    [scheduleSettle, revealOlderTurns],
  );

  // Question & permission reply/reject handlers
  /** The asks API id of a parked ask, refetching the asks once when it is not listed yet. */
  const parkedAskIdFor = useCallback(
    async (requestId: string, kind: 'question' | 'permission' = 'question'): Promise<string | undefined> => {
      const mapped = parkedAskIdByRequest.get(requestId);
      if (mapped) return mapped;
      const listed = parkedAsks.find((ask) => ask.kind === kind && ask.request_id === requestId);
      if (listed) return listed.id;
      const { data } = await refetchAsks();
      return data?.asks.find((ask) => ask.kind === kind && ask.request_id === requestId)?.id;
    },
    [parkedAskIdByRequest, parkedAsks, refetchAsks],
  );

  const handleQuestionReply = useCallback(
    async (requestId: string, answers: string[][]) => {
      // A live question is answered on the runtime; a parked one through the asks API.
      if (!liveQuestions.some((q) => q.id === requestId)) {
        const askId = await parkedAskIdFor(requestId, 'question');
        if (askId) {
          await answerParkedAsk({ askId, answer: { answers } });
          setHeldQuestion((held) => (held?.id === requestId ? null : held));
          return;
        }
      }
      if (!runtimeReady) throw new Error('Runtime not ready');
      await answerQuestion(requestId, answers);
    },
    [runtimeReady, liveQuestions, parkedAskIdFor, answerParkedAsk],
  );

  // Permission reply — mirrors apps/web `handlePermissionReply`:
  // - live permission → runtime (`answerPermission`)
  // - parked permission (after 180s, worker/trigger, stopped sandbox) → asks API
  //   (`answerParkedAsk`) without requiring `runtimeReady`.
  // Always rethrows on failure so `PermissionPromptCard` resets its busy state,
  // surfaces an error toast, and keeps the card actionable (never optimistic).
  const handlePermissionReply = useCallback(
    async (requestId: string, reply: PermissionReply) => {
      const isLive = livePermissions.some((p) => p.id === requestId);
      if (!isLive) {
        const askId = await parkedAskIdFor(requestId, 'permission');
        if (askId) {
          await answerParkedAsk({ askId, answer: { reply } });
          return;
        }
      }
      if (!runtimeReady) {
        throw new Error('Session is not connected yet. Try again in a moment.');
      }
      try {
        await answerPermission(requestId, reply);
      } catch (err: any) {
        log.error('[SessionPage] Permission reply failed:', err?.message || err);
        throw err;
      }
    },
    [livePermissions, parkedAskIdFor, answerParkedAsk, runtimeReady],
  );

  // Inline-code file paths in the transcript open the file viewer.
  const markdownActions = useMemo(() => ({ onOpenFile: handleFileMention }), [handleFileMention]);

  const handleQuestionReject = useCallback(
    async (requestId: string) => {
      // Skipping a parked question closes it; nothing runs, so nothing is stopped.
      if (!liveQuestions.some((q) => q.id === requestId)) {
        const askId = await parkedAskIdFor(requestId);
        if (askId) {
          await answerParkedAsk({ askId, answer: { dismiss: true } });
          setHeldQuestion((held) => (held?.id === requestId ? null : held));
          return;
        }
      }
      if (!runtimeReady) throw new Error('Runtime not ready');
      await rejectQuestion(requestId);
      // A member who may not stop the run only dismisses the question.
      if (canStop) handleStop();
    },
    [runtimeReady, canStop, handleStop, liveQuestions, parkedAskIdFor, answerParkedAsk],
  );

  // The question step on screen, so a clarification names that question.
  const questionStepRef = useRef(0);
  const handleQuestionStepChange = useCallback((step: number) => {
    questionStepRef.current = step;
  }, []);
  useEffect(() => {
    questionStepRef.current = 0;
  }, [activeQuestion?.id]);

  // The chat input while a question is open: a clarification, sent as a
  // steer (web's `onDiscuss`), never an answer. The question stays open.
  const handleQuestionClarify = useCallback(
    (text: string, options: PromptOptions) => {
      const trimmed = text.trim();
      if (!trimmed || !activeQuestion) return;
      // The send parks the question: hold its card until the asks list has it.
      setHeldQuestion(activeQuestion);
      // Sent: the keyboard goes down (iOS and Android), so the question card
      // and the agent's reply are in view.
      KeyboardController.dismiss();
      const asked =
        activeQuestion.questions[questionStepRef.current]?.question ??
        activeQuestion.questions.map((q) => q.question).join('\n');
      void handleEnqueue(
        `Please clarify this question (this is not my answer):\n${asked}\n\n${trimmed}`,
        options,
        undefined,
        'steer',
        false,
      )
        .then(() => void refetchAsks())
        .catch(() => setHeldQuestion(null));
    },
    [activeQuestion, handleEnqueue, refetchAsks],
  );

  // Command handler — executes a slash command via the server
  const handleCommand = useCallback(
    async (cmd: Command, args?: string) => {
      if (!runtimeReady) return;
      // A command creates its turn through the stream, not optimistically, so
      // it has no send scroll: show the result by sticking to the end.
      stickToEnd();
      setLocalSessionStatus(sessionId, { type: 'busy' });
      try {
        const current = resolvedRef.current;
        await executeRuntimeCommand({
          sessionId,
          command: cmd.name,
          args: args || '',
          ...(current.agent?.name ? { agent: current.agent.name } : {}),
          ...(current.modelKey ? { model: `${current.modelKey.providerID}/${current.modelKey.modelID}` } : {}),
          ...(current.variant ? { variant: current.variant } : {}),
        });
      } catch (err: any) {
        log.error('[SessionPage] Command failed:', err?.message || err);
        setLocalSessionStatus(sessionId, { type: 'idle' });
        // A runtime without slash commands answers in its own words.
        const unsupported = unsupportedFeatureMessage(err);
        if (unsupported) toast.error(unsupported);
      }
    },
    [runtimeReady, sessionId, stickToEnd, toast],
  );

  // A pick that is still switching the session keeps a command in the composer.
  const handleComposerCommand = useCallback(
    (cmd: Command, args?: string) => {
      if (pendingSwitch()) {
        toast.info('The agent is switching. Send the command again in a moment.');
        return false;
      }
      void handleCommand(cmd, args);
    },
    [handleCommand, pendingSwitch, toast],
  );

  // Only the working turn (`SessionLogTurn.live`) receives the status;
  // other turns get stable values, so their memoized rows skip stream renders.
  // Every turn gets `pendingQuestions`
  // (one stable store array) so a pending question tool part is hidden in
  // whichever turn holds it.
  // Whether the working turn's row is inside the viewport: off screen, its
  // shimmer and busy dot matrix stop looping (KRTX-1638). RN requires the
  // callback to be one stable function, so it reads the id through a ref.
  // ponytail: per turn, not per row. A tall working turn whose top is visible
  // counts as on screen; go per row if that measurably costs frames.
  // The agent-run layout, session status, and working-turn viewability reach
  // the rows through a store, not through `renderTurn`: a new `renderTurn`
  // re-renders every mounted cell, and these change while a reply streams or
  // while the user scrolls. Each row selects its own slice (`TurnRow`); only a
  // row whose slice changed re-renders.
  const [turnLiveStore] = useState(() =>
    createRowStore<TurnLive>({ layout: agentRunLayout, status: sessionStatus, workingOnScreen: true }),
  );
  useLayoutEffect(() => {
    const current = turnLiveStore.get();
    if (current.layout === agentRunLayout && current.status === sessionStatus) return;
    turnLiveStore.set({ layout: agentRunLayout, status: sessionStatus, workingOnScreen: current.workingOnScreen });
  }, [turnLiveStore, agentRunLayout, sessionStatus]);

  const foldsStartedWork = useCallback((id: string) => !!agentRunLayout.propsOf(id).foldStartedWork, [agentRunLayout]);
  const findAnchorOf = useCallback((id: string) => agentRunLayout.anchorOf.get(id), [agentRunLayout]);

  const setWorkingTurnOnScreen = useCallback(
    (onScreen: boolean) => {
      const current = turnLiveStore.get();
      if (current.workingOnScreen === onScreen) return;
      turnLiveStore.set({ ...current, workingOnScreen: onScreen });
    },
    [turnLiveStore],
  );
  // The row's list key, not the turn's id: a row keeps its first key when its
  // turn gets another id (`useTailTurns`), and the list reports keys.
  const workingRowIndex = useMemo(
    () => (workingTurnId === null ? -1 : listTurns.findIndex((turn) => turn.id === workingTurnId)),
    [listTurns, workingTurnId],
  );
  const workingRowKey = workingRowIndex < 0 ? workingTurnId : keyOf(listTurns[workingRowIndex]);
  const workingRowRef = useRef({ key: workingRowKey, index: workingRowIndex });
  workingRowRef.current = { key: workingRowKey, index: workingRowIndex };
  // The list re-checks viewability on a data change or the next scroll, but
  // reports only when the viewable SET changes. This effect is the fallback
  // for a working-turn change that leaves the set as it was (a turn appended
  // below the viewport): recompute from the last reported set. Before the
  // first report the set is unknown and the turn counts as on screen.
  const viewableReportRef = useRef<ViewableReport | null>(null);
  useEffect(() => {
    setWorkingTurnOnScreen(rowOnScreen(viewableReportRef.current, workingRowKey, workingRowIndex));
  }, [workingRowKey, workingRowIndex, setWorkingTurnOnScreen]);
  const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: { key: string; index?: number | null }[] }) => {
    viewableReportRef.current = viewableReport(viewableItems);
    const { key, index } = workingRowRef.current;
    setWorkingTurnOnScreen(rowOnScreen(viewableReportRef.current, key, index));
  }).current;

  // Memoize per-turn failed-send uploadStatus objects so `React.memo` on
  // `SessionTurn` stays valid across stream renders.
  const uploadStatusByTurnId = useMemo(() => {
    const ids = Object.keys(failedSends);
    if (ids.length === 0) return EMPTY_UPLOAD_STATUS_MAP;
    const map = new Map<string, UserMessageUploadStatus>();
    for (const id of ids) {
      map.set(id, { state: 'failed', onRetry: () => handleRetrySend(id) });
    }
    return map;
  }, [failedSends, handleRetrySend]);

  // The prompts that can carry a time. Stable while a reply streams, so the
  // timestamp map and `renderTurn` are not rebuilt.
  const timedTurns = useShallowStableArray(
    useMemo(
      () =>
        turns.map((turn, index) => {
          const suppressed =
            lastCompactionTurnIndex > index &&
            isSuppressedFailedCompaction({
              compaction: turn.compaction,
              isTurnWorking: turn.live,
              turnIndex: index,
              lastCompactionTurnIndex,
            });
          if (suppressed || agentRunLayout.absorbed.has(turn.id) || turn.compaction || turn.internal) return null;
          // The prompt carries the time. One without a time falls back to its first reply.
          return turn.user.created_at ? turn.user : turn;
        }),
      [turns, lastCompactionTurnIndex, agentRunLayout.absorbed],
    ),
  );
  const timestampLocale = resolveTurnTimestampLocale(i18n?.language) ?? undefined;
  // "Today" is read again when the day changes under an open session.
  const today = useToday();
  const timestampsByTurn = useMemo(() => {
    const times = timedTurns.flatMap((timed) => {
      if (!timed) return [];
      return 'message_id' in timed
        ? [{ id: timed.message_id, ms: recordTimeMs(timed.created_at) }]
        : [{ id: timed.id, ms: turnTimestampMs(timed) }];
    });
    return turnTimestampMap(times, { nowMs: Date.now(), locale: timestampLocale });
  }, [timedTurns, timestampLocale, today]);

  const renderTurnBody = useCallback<TurnBodyRender>(
    (item, index, runProps, absorbed, isWorkingTurn, status, onScreen) => {
      const id = item.id;
      // Web: a failed compaction attempt with a later compaction turn is
      // history — it keeps its row (stable keys, layout) but renders nothing.
      const suppressed =
        lastCompactionTurnIndex > index &&
        isSuppressedFailedCompaction({
          compaction: item.compaction,
          isTurnWorking: item.live,
          turnIndex: index,
          lastCompactionTurnIndex,
        });
      // The turn list is read through the ref: depending on `turns` would
      // re-render every row on each stream delta.
      // An agent run's other turns draw nothing: the run's anchor folds them (KRTX-4732).
      const gap = suppressed || absorbed ? 0 : turnGapAt(turnsRef.current, index);
      const timestamp = timestampsByTurn.get(id);
      return (
        <View style={gap > 0 ? { marginTop: gap } : undefined}>
          {suppressed || absorbed ? null : (
          <SessionTurn
            turn={item}
            {...runProps}
            sessionStatus={status}
            suppressBusyIndicator={isWorkingTurn && suppressWorkingBusy}
            startingLabel={startingTurnId === id ? t('bots.chat.starting') : undefined}
            sessionId={sessionId}
            permissions={pendingPermissions}
            pendingQuestions={pendingQuestions}
            onPermissionReply={handlePermissionReply}
            agentNames={agentNames}
            onFileMention={handleFileMention}
            onSessionMention={handleSessionMention}
            commands={commands}
            editingText={rewindTarget?.messageId === id ? rewindTarget.text : null}
            editPending={rewindTarget?.messageId === id ? editPending : false}
            onEditStart={handleEditStart}
            onEditCancel={handleEditCancel}
            onEditSend={handleEditSend}
            rewindDisabled={rewindDisabled}
            queueState={interruptedIds.has(id) ? 'interrupted' : null}
            uploadStatus={uploadStatusByTurnId.get(id)}
            sender={senderOf(id)}
            sessionAuthor={sessionAuthorOf(id)}
            stoppedBy={stoppedByOf(id)}
            onScreen={onScreen}
            changeRequests={changesByTurn.get(id)}
            changeRequestsOf={runProps.runTurns ? changeRequestsOf : undefined}
            onOpenChangeRequest={openChangeRequest}
            timestampLabel={timestamp?.display}
            timestampA11yLabel={timestamp?.accessibilityLabel}
          />
          )}
        </View>
      );
    },
    [lastCompactionTurnIndex, suppressWorkingBusy, startingTurnId, t, turnGapAt, timestampsByTurn, sessionId, pendingPermissions, pendingQuestions, handlePermissionReply, agentNames, handleFileMention, handleSessionMention, commands, rewindTarget, editPending, handleEditStart, handleEditCancel, handleEditSend, rewindDisabled, interruptedIds, uploadStatusByTurnId, senderOf, changesByTurn, changeRequestsOf, openChangeRequest, sessionAuthorOf, stoppedByOf],
  );

  const renderTurn = useCallback(
    ({ item, index }: { item: SessionLogTurn; index: number }) => (
      <TurnRow store={turnLiveStore} item={item} index={index + hiddenCount} render={renderTurnBody} />
    ),
    [turnLiveStore, renderTurnBody, hiddenCount],
  );


  const handleRemoveQueued = useCallback(async (promptId: string) => {
    if (!projectId || !projectSessionId) return;
    try {
      const removed = await removeQueued(promptId);
      // Its bubble waited with it: nothing will echo it now.
      for (const id of removed.removed_message_ids ?? [removed.message_id]) removeOptimisticMessage(sessionId, id);
      toast.info('Removed from queue', {
        action: {
          label: 'Undo',
          kind: 'undo',
          onPress: () => void createSessionPrompt(projectId, projectSessionId, {
            clientMessageId: removed.client_message_id,
            messageId: removed.message_id,
            parts: removed.parts,
            ...(removed.placement ? { placement: removed.placement } : {}),
            ...(removed.overrides ? { overrides: removed.overrides } : {}),
            remintOnDelivery: true,
          }).then(refreshQueue).catch(() => toast.error('Could not restore message. Try again.')),
        },
      });
    } catch (error) {
      log.error('[SessionPage] Could not remove prompt:', error);
      toast.error('Could not remove message. Try again.');
    }
  }, [projectId, projectSessionId, sessionId, removeQueued, refreshQueue, toast]);
  const hasInterrupt = typeof interruptQueued === 'function';
  const inputSlot = useMemo(() => {
    if (queuedMessages.length === 0) return undefined;
    return [
      <QueuePanel
        key={`queue-${sessionId}`}
        messages={queuedMessages}
        onRemove={handleRemoveQueued}
        onSendNow={handleQueueSendNow}
        onStopAndSend={hasInterrupt && isBusy && canStop ? handleQueueStopAndSend : undefined}
        senderOf={queuedSender}
        actionsOf={queuedActions}
      />,
    ];
  }, [
    queuedMessages,
    sessionId,
    handleRemoveQueued,
    handleQueueSendNow,
    hasInterrupt,
    isBusy,
    canStop,
    handleQueueStopAndSend,
    queuedSender,
    queuedActions,
  ]);

  // ── Older history (COR-144) ─────────────────────────────────────────────
  // "Show 100 earlier messages" above the first turn. The older turns prepend
  // above the reader, and most of them mount only as the reader scrolls up: the
  // list holds a guess of their height until then. `holdPosition` keeps the turn
  // the reader sees in place through both.
  const handleLoadOlder = useCallback(() => {
    haptics.tap();
    leaveEnd();
    setHoldPosition(true);
    void loadOlderRef.current()
      .catch((error: unknown) => {
        log.warn('[SessionPage] Loading older messages failed:', error instanceof Error ? error.message : error);
        toast.error('Could not load earlier messages');
      })
      // The native position fix scrolls the list: not the reader's scroll.
      .finally(() => markOwnScroll(OLDER_HOLD_POSITION_MS));
  }, [leaveEnd, markOwnScroll, toast]);
  const hasTurns = turns.length > 0;
  // Always a view: the native position hold counts the list's children, and a
  // header that comes and goes moves the count.
  const olderHistoryHeader = useMemo(
    () => (
      <View collapsable={false}>
        {hiddenCount === 0 && (hasOlder || olderFailed) ? (
          <OlderMessagesButton hasOlder={hasOlder} olderFailed={olderFailed} isLoadingOlder={isLoadingOlder} turnCount={hasTurns ? 1 : 0} onPress={handleLoadOlder} />
        ) : null}
      </View>
    ),
    [hiddenCount, hasOlder, olderFailed, isLoadingOlder, hasTurns, handleLoadOlder],
  );

  // The list's footer, memoized: an inline element is a new footer on every
  // page render (each stream tick), and the list re-renders it each time.
  const listFooter = useMemo(
    () => (
      <View>
        <View className="px-4">
          {/* Web: the optimistic compaction marker, where the real
              compaction turn will mount, until that turn exists. */}
          {isCompacting && !hasCompactionTurn ? (
            <View style={{ marginTop: hasTurns ? webSpace(12) : webSpace(2) }}>
              <CompactionMarker running />
            </View>
          ) : null}
          {/* Web: busy with no turn to attach the row to. */}
          {showTranscriptBusyRow ? (
            <SessionBusyIndicator
              sessionId={sessionId}
              statusText={BUSY_WORKING_LABEL}
              style={hasTurns ? { marginTop: webSpace(2.5) } : undefined}
            />
          ) : null}
          {/* Web `HeldMessageList` above the composer: messages another agent sent that wait on the person. */}
          {projectId && projectSessionId ? <HeldMessages projectId={projectId} sessionId={projectSessionId} live={isBusy} /> : null}
        </View>
        {/* The height the floating composer covers. */}
        <View testID="session-list-end-padding" style={endPaddingStyle} />
      </View>
    ),
    [isCompacting, hasCompactionTurn, hasTurns, showTranscriptBusyRow, sessionId, projectId, projectSessionId, isBusy, endPaddingStyle],
  );

  const listContentContainerStyle = useMemo(() => ({ paddingTop: listTopInset }), [listTopInset]);
  const refreshControl = useMemo(
    () => (
      <AppRefreshControl
        refreshing={pulling}
        onRefresh={handlePullRefresh}
        // Android draws the spinner over the list: start it below the
        // floating header and its fade, not under them.
        progressViewOffset={listTopInset}
      />
    ),
    [pulling, handlePullRefresh, listTopInset],
  );

  const title = sessionTitle ?? (session?.title || 'New session');

  // ── Sub-agent relationship (COR-162) ────────────────────────────────────
  // The same relation as the session list (`metadata.spawned_by_session`,
  // `lib/session/sub-agents.ts`), computed by `ProjectScreen` over the
  // project session rows. The parent opens through the project-session open
  // path (`onOpenProjectSession`), like a drawer row; the sub-agent list is
  // ProjectScreen's (`onOpenSubAgents`), also opened by the `···` menus.
  // The header's avatar stack opens who can open this session.
  const participantsSheetRef = useRef<SheetRef>(null);
  const openParticipantsSheet = useCallback(() => participantsSheetRef.current?.open(), []);
  // The session's previews and files: web's right side panel (KRTX-6249).
  const panelSheetRef = useRef<SheetRef>(null);
  const openPanelSheet = useCallback(() => panelSheetRef.current?.open(), []);
  const participantsLink = useMemo(
    () => (projectId && projectSessionId ? { url: sessionWebUrl(projectId, projectSessionId), title } : null),
    [projectId, projectSessionId, title],
  );
  // No open path, nothing to open: the chip hides rather than dead-ends.
  const headerRelation = onOpenProjectSession ? (subAgentRelationValue ?? null) : null;
  const handleSubAgentRelationPress = useCallback(() => {
    if (!headerRelation) return;
    if (headerRelation.type === 'child') {
      onOpenProjectSession?.(headerRelation.parent);
    } else {
      onOpenSubAgents?.();
    }
  }, [headerRelation, onOpenProjectSession, onOpenSubAgents]);

  // Before the `···`, once the session opened a change request. Not in a sub-agent's thread.
  const changeRequestsButton =
    sessionChanges.length > 0 && !isSubThread ? (
      <SessionChangeRequestsButton items={sessionChanges} onPress={openChangeRequests} />
    ) : undefined;

  return (
    // Around the header too: its button, the sheets and the turns' rows read the same change requests.
    <SessionChangeRequestsProvider
      projectId={projectId}
      sessionId={projectSessionId}
      busy={isBusy}
      changeCount={sessionChanges.length}
    >
    <View style={FILL} className="bg-background">
      {/* Floating menu button — opens the project drawer (every project page
          shows it, Jay 2026-09-16). `fade`: turns scroll under the button and
          the status bar, so they fade out there instead of showing through.
          `title`: the thread's title (COR-140), centred between the
          hamburger and the right-side controls. The legacy static header bar
          this used to branch on (`chrome === 'header'`) rendered nowhere —
          no call site ever passed it — so it was deleted with the
          inline-rename state that belonged only to it (COR-140 remaining
          part). */}
      <FloatingMenuButton
        onPress={onOpenDrawer}
        fade
        replace={
          finding ? <FindInChatBar turns={turns} commands={commands} foldsStartedWork={foldsStartedWork} /> : undefined
        }
        title={
          <SessionThreadTitle
            title={title}
            leading={sessionTitleLeading}
            onPress={onRenamePress}
          />
        }
      >
        {/* The agent is picked in the model sheet's Agent tab (Jay,
            2026-09-23), not here. The `···` button opens the session actions
            sheet (COR-140 Task 5) for the open thread's session. A thread
            whose project session has not loaded yet has no `···`, so the
            relation chip (or nothing) holds the edge there. With the `···`,
            the sub-agent count is its Subagents item (KRTX-5564): the chip
            keeps only the link up to the parent. */}
        {onOpenRightDrawer ? (
          <ProjectHeaderActions
            onOpenMore={onOpenRightDrawer}
            onOpenPanel={projectId && projectSessionId ? openPanelSheet : undefined}
            changeRequests={changeRequestsButton}>
            <SessionParticipantStack participants={participants} onPress={openParticipantsSheet} />
            <SubAgentHeaderChip relation={headerRelation} countInMenu onPress={handleSubAgentRelationPress} />
          </ProjectHeaderActions>
        ) : (
          <ProjectHeaderActions changeRequests={changeRequestsButton}>
            <SubAgentHeaderChip relation={headerRelation} onPress={handleSubAgentRelationPress} />
          </ProjectHeaderActions>
        )}
      </FloatingMenuButton>
      <SessionParticipantsSheet
        ref={participantsSheetRef}
        participants={participants}
        link={participantsLink}
        onAddPeople={onAddPeople}
      />
      {projectId ? (
        <SessionChangeRequestSheets ref={changeSheetsRef} projectId={projectId} items={sessionChanges} />
      ) : null}

      {/* Messages + Fresh Session Hero — flat continuation of the page surface. */}
      <View style={{ flex: 1 }} className="bg-background">
        {/* No `KeyboardGestureArea` offset here: it extends the keyboard's
            area over the composer, and the system then floats the `+` menu
            above the whole input. */}
        <View style={FILL}>
        <ConnectorHandoffContext.Provider value={connectorHandoffApi}>
        <MarkdownActionsProvider value={markdownActions}>
        <FindScroll
          listRef={flatListRef}
          turnsRef={turnsRef}
          offsetRef={currentOffsetRef}
          top={listTopInset}
          anchorOf={findAnchorOf}
          onMove={releaseForFind}
          failureRef={findFailureRef}>
        <FlatList
          ref={flatListRef}
          style={LIST_DRAWS_UNDER_KEYBOARD}
          contentInset={extentContentInset}
          data={listTurns}
          contentOffset={OPENS_AT_END}
          renderItem={renderTurn}
          keyExtractor={keyOf}
          onViewableItemsChanged={onViewableItemsChanged}
          viewabilityConfig={VIEWABILITY_CONFIG}
          initialNumToRender={INITIAL_TURNS_TO_RENDER}
          maxToRenderPerBatch={5}
          // 7 screens (3 above, 3 below the viewport): a turn is a tall
          // render unit; keep memory bounded while avoiding upper-spacer
          // height jumps when scrolling up.
          // Never enable `removeClippedSubviews` on Android: detaching
          // selectable `ReactTextView`s causes "Selection cancelled" /
          // `android.widget.Editor` crashes.
          windowSize={7}
          updateCellsBatchingPeriod={32}
          contentContainerStyle={listContentContainerStyle}
          ListHeaderComponent={olderHistoryHeader}
          maintainVisibleContentPosition={holdPosition ? MAINTAIN_FIRST_VISIBLE : undefined}
          showsVerticalScrollIndicator={false}
          overScrollMode="never"
          // Prevent Android `ReactScrollView` from yanking scroll position back
          // down to focused `selectable` `ReactTextView`s on layout or keyboard
          // dismiss (`requestChildFocus` / `requestChildRectangleOnScreen`).
          scrollsChildToFocus={false}
          scrollEventThrottle={16}
          onScroll={handleListScroll}
          onScrollBeginDrag={handleScrollBeginDrag}
          onMomentumScrollEnd={handleMomentumScrollEnd}
          onScrollEndDrag={handleScrollEndDrag}
          onTouchStart={handleListTouchStart}
          onTouchEnd={handleListTouchEnd}
          onTouchCancel={handleListTouchEnd}
          onContentSizeChange={handleContentSizeChange}
          onLayout={handleListLayout}
          // WhatsApp-style: drag the message list down to dismiss the keyboard.
          // 'interactive' makes the keyboard track the finger on iOS; Android
          // falls back to 'on-drag' (closes once the user starts scrolling).
          keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
          keyboardShouldPersistTaps="handled"
          refreshControl={refreshControl}
          ListFooterComponent={listFooter}
          onScrollToIndexFailed={handleScrollToIndexFailed}
        />
        </FindScroll>
        </MarkdownActionsProvider>
        </ConnectorHandoffContext.Provider>
        </View>

        {/* The composer floats over the list at the bottom of this view:
            GPU-composited `translateY` lifts it with the keyboard without
            triggering per-frame Yoga layout. `box-none`: taps reach the list
            everywhere but on the composer. */}
        <View pointerEvents="box-none" style={COMPOSER_OVERLAY}>
        <ComposerBottomFade testID="session-composer-fade" background={pageBackground} bottomInset={insets.bottom} />
        <View
          pointerEvents="box-none"
          style={[FILL, !hasQuestion && settledKeyboardHeight > 0 ? { paddingBottom: settledKeyboardHeight } : undefined]}
        >
        {(heroMounted || showFreshHero) && !hasQuestion ? <FreshSessionHero opacity={heroOpacity} visible={showFreshHero} /> : null}
        {placeholder !== 'none' && !isBusy && queuedMessages.length === 0 && !hasQuestion ? (
          <TranscriptPlaceholder state={placeholder} onRetry={retryTranscriptLoad} />
        ) : null}

        {/* The agent's question takes the whole space between the header and
            the chat input, which stays: answers are given in the card, and the
            chat input asks the agent about the question (a clarification,
            never an answer), as on web. */}
        {hasQuestion && activeQuestion ? (
          <QuestionPromptOverlay
            topPadding={insets.top + QUESTION_TOP_GAP}
            bottomInset={bottomInset}
            keyboardInset={keyboardInset}
            keyboardProgress={keyboardProgress}
          >
            <QuestionPrompt
              key={activeQuestion.id}
              request={activeQuestion}
              onReply={handleQuestionReply}
              onReject={handleQuestionReject}
              onStepChange={handleQuestionStepChange}
              fill
            />
          </QuestionPromptOverlay>
        ) : null}
        </View>

      {/* No fill of its own: the fade behind it is the project drawer's. */}
      <Reanimated.View
        testID="session-composer-block"
        pointerEvents="box-none"
        style={[bottomStaticStyle, composerTranslateStyle]}
      >
        {!hasQuestion ? (
          <ScrollToBottomButton visible={scrollButtonVisible} reduceMotion={reduceMotion} onPress={jumpToEnd} />
        ) : null}
      {/* The composer area, without the inset: the list's end padding. */}
      <View
        testID="session-composer-area"
        onLayout={handleComposerAreaLayout}>
      {/* Pending permission and colleague/standing access cards stay visible and
          actionable even when a stopped/dropped sandbox or Find-in-chat hides
          the composer. */}
      {!hasQuestion ? (
        <>
          <PermissionPromptCard
            containerClassName="px-4 pb-2"
            sessionId={sessionId}
            permissions={pendingPermissions}
            sessionControls={runtimeReady}
            onReply={handlePermissionReply}
          />
          {projectId ? (
            <SessionAccessPrompt
              key={`access-${projectSessionId}`}
              containerClassName="px-4 pb-2"
              projectId={projectId}
              asks={accessAsks}
            />
          ) : null}
        </>
      ) : null}
      {/* Searching: the keyboard is the search field's. The composer waits, its draft kept. */}
      <View style={finding ? HIDDEN_COMPOSER : undefined}>
      {/* Sandbox health pill — full-width row immediately above the chat
          input. Self-hides (returns null) when the sandbox is reachable,
          so it takes no layout space the rest of the time. */}
      {!hasQuestion && !midSessionIssue && <SandboxHealthPill onHealth={handleHealthPress} />}

      {/* Bottom area — question prompt OR chat input, above the safe area. */}
        <View>
          {projectId && projectSessionId ? (
            <SessionPendingApprovals
              key={`approvals-${projectId}-${projectSessionId}`}
              projectId={projectId}
              sessionId={projectSessionId}
              isBusy={isBusy}
              streamConnected={streamConnected}
            />
          ) : null}
          {/* The session stopped mid-way: the card takes the composer's place. */}
          {midSessionIssue ? (
            <View className="px-4 pb-3 pt-1">
              <SessionIssueCard
                issue={midSessionIssue}
                layout="card"
                onRetry={handleMidSessionResume}
                onRestart={handleMidSessionRestart}
                onBack={midSessionIssue === 'missing' || midSessionIssue === 'lost' ? onBack : undefined}
                busy={recoveringRuntime}
                canManage={canManageLifecycle}
                sessionId={sessionId}
              />
            </View>
          ) : null}
          {/* Hidden, not unmounted, under the card: the draft and its files stay. */}
          <View style={midSessionIssue ? HIDDEN_COMPOSER : undefined}>
          <SessionChatInput
            // A new field per question: the draft typed before it waits (and
            // comes back after), and the keyboard stays as it was. A new field
            // per session too: SessionPage is not remounted on an in-place
            // thread swap, and a kept field would carry the old thread's text
            // and attachments into the new one (and save them under its draft
            // key). The old text is already scheduled under its own key.
            key={activeQuestion ? `clarify-${activeQuestion.id}` : `composer-${sessionId}`}
            autoFocus={bottomSwap.keepKeyboard}
            onSend={hasQuestion ? handleQuestionClarify : handleSend}
            onStop={hasQuestion ? undefined : canStop ? handleStop : undefined}
            isBusy={hasQuestion ? false : isBusy}
            initialText={hasQuestion ? '' : savedInputText}
            onTextChange={hasQuestion ? undefined : handleTextChange}
            draftKey={hasQuestion ? null : draftKey({ kind: 'session', sessionId })}
            agent={resolved.agent}
            agents={resolvedAgents}
            onAgentChange={handleAgentChange}
            onCreateAgent={onCreateAgent}
            model={resolvedModel}
            models={models}
            modelsLoading={modelsLoading}
            agentsLoading={agentsLoading}
            modelUnavailable={modelUnavailable}
            onConnectModel={handleConnectModel}
            modelKey={resolvedModelKey}
            variant={resolved.variant}
            variants={resolvedVariants}
            onModelChange={handleModelChange}
            onVariantSet={handleVariantSet}
            sessions={allSessions}
            currentSessionId={sessionId}
            sandboxUrl={sandboxUrl}
            projectId={projectId}
            // Files go through the prompt inbox, which delivers to the
            // session's root: a sub-agent's thread sends text only.
            canAttach={Boolean(projectId && projectSessionId) && !isSubThread && !hasQuestion}
            disabled={subThreadReadOnly || Boolean(midSessionIssue)}
            placeholder={
              subThreadReadOnly
                ? 'This sub-agent takes no messages'
                : hasQuestion
                  ? 'Have a question? Ask for clarification'
                  : undefined
            }
            onEnqueue={hasQuestion ? undefined : handleEnqueue}
            commands={hasQuestion ? undefined : composerCommands}
            onCommand={hasQuestion ? undefined : handleComposerCommand}
            inputSlot={inputSlot}
          />
          </View>
        </View>
      </View>
      </View>
      </Reanimated.View>
        </View>
      </View>

      <ConnectProviderSheet
        ref={connectSheetRef}
        projectId={projectId ?? ''}
        onRefetchModels={refetchModelCount}
      />

      <ConnectorAuthSheet ref={connectorAuthSheetRef} request={connectorHandoffRequest} />

      {/* The header's panel button: this session's previews and files (KRTX-6249). */}
      {projectId && projectSessionId ? (
        <SessionPanelSheet
          ref={panelSheetRef}
          sessionId={sessionId}
          projectId={projectId}
          projectSessionId={projectSessionId}
        />
      ) : null}

      {/* File taps: tool rows (ToolNavigation.openFile), attachment tiles, file mentions */}
      <ToolFilePreviewHost />

      {/* Show/preview taps (ToolNavigation.openPreview): in-session over the
          thread, so a one-tap close returns to the same position (KRTX-602). */}
      <SandboxPreviewSheet />

      {/* The activity summary rows' sheet (ActivityBurst) */}
      {/* Given the connector hand-off so a Connect inside it dismisses the
          activity sheet before the auth sheet opens (never two overlays). */}
      <ActivitySheetHost sessionId={sessionId} markdownActions={markdownActions} connectorHandoff={connectorHandoffApi} />
    </View>
    </SessionChangeRequestsProvider>
  );
}

/**
 * Memoized so a parent render with unchanged props does not re-render the
 * thread. Callers pass stable callbacks.
 */
export const SessionPage = React.memo(function SessionPage(props: SessionPageProps) {
  const { user } = useAuthContext();
  return (
    <SessionFileScope projectId={props.projectId} sessionId={props.projectSessionId} userId={user?.id}>
      <SessionPageImpl {...props} />
    </SessionFileScope>
  );
});

const FILL = { flex: 1 } as const;
/** No layout event for this long: the composer has stopped growing or folding. */
const COMPOSER_REST_MS = 50;

/** The question card starts under the floating header row: its 8pt offset, the button, and an 8pt gap. */
const QUESTION_TOP_GAP = 8 + HEADER_BUTTON_PT + 8;
/** Fills its parent: the overlay over the message area. */
const COMPOSER_OVERLAY = { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 } as const;

/**
 * Animates the QuestionPrompt overlay's bottom clearance on the UI thread in
 * lockstep with `composerTranslateStyle` while a question is active, instead of
 * snapping only after keyboard `onEnd`. Unmounted when no question is active so
 * normal chat keyboard motion pays zero per-frame layout work.
 */
const QuestionPromptOverlay = React.memo(function QuestionPromptOverlay({
  topPadding,
  bottomInset,
  keyboardInset,
  keyboardProgress,
  children,
}: {
  topPadding: number;
  bottomInset: number;
  keyboardInset: SharedValue<number>;
  keyboardProgress: SharedValue<number>;
  children: React.ReactNode;
}) {
  const animatedStyle = useAnimatedStyle(() => {
    const shift = Math.max(0, keyboardInset.value - bottomInset * keyboardProgress.value);
    return { paddingTop: topPadding, paddingBottom: shift };
  }, [topPadding, bottomInset]);

  return <Reanimated.View style={[FILL, animatedStyle]}>{children}</Reanimated.View>;
});

/** What the transcript's rows read through `TurnRow` instead of `renderTurn`. */
interface TurnLive {
  layout: AgentRunLayout;
  status: SessionStatus | undefined;
  workingOnScreen: boolean;
}

type TurnBodyRender = (
  item: SessionLogTurn,
  index: number,
  runProps: AgentRunRowProps,
  absorbed: boolean,
  isWorkingTurn: boolean,
  sessionStatus: SessionStatus | undefined,
  onScreen: boolean,
) => React.ReactElement;

const HIDDEN_COMPOSER = { display: 'none' } as const;

/**
 * One transcript row. It reads its agent-run props and, for the working
 * turn only, the session status and viewport visibility from the page's store.
 * A status or scroll-viewability change re-renders the working row alone; a
 * run change re-renders only the rows whose run props changed
 * (`useAgentRunLayout` keeps the others' objects).
 */
const TurnRow = React.memo(function TurnRow({
  store,
  item,
  index,
  render,
}: {
  store: RowStore<TurnLive>;
  item: SessionLogTurn;
  index: number;
  render: TurnBodyRender;
}) {
  const id = item.id;
  const runProps = useRowStore(store, (live) => live.layout.propsOf(id));
  const absorbed = useRowStore(store, (live) => live.layout.absorbed.has(id));
  // A hosted run's report that still works draws inside this row (KRTX-5377).
  const isWorkingTurn = item.live || (!!runProps.runHosted && !!runProps.runTurns?.some((turn) => turn.live));
  const sessionStatus = useRowStore(store, (live) => (isWorkingTurn ? live.status : undefined));
  const onScreen = useRowStore(store, (live) => (isWorkingTurn ? live.workingOnScreen : true));
  return render(item, index, runProps, absorbed, isWorkingTurn, sessionStatus, onScreen);
});

/** Web: `ease-[cubic-bezier(0.23,1,0.32,1)]` on the scroll-to-bottom button. */
const SCROLL_BUTTON_EASING = ReanimatedEasing.bezier(0.23, 1, 0.32, 1);

/**
 * ScrollToBottomButton — a centred 40pt circular Liquid Glass lens directly
 * above the composer, shown once the reader is more than 120pt of content away
 * from the end. In: opacity + scale 0.94 → 1 on a 200ms critically damped
 * spring (no bounce). Out: `duration-fast` on ease-out. Reduce Motion: opacity
 * only, no scale. Tapping glides to the end and follows from there.
 *
 * `visible` (0 or 1) is a shared value the page writes when the button's
 * state flips. The animation runs on the UI thread; only this component
 * re-renders, for its touch and accessibility state.
 *
 * iOS 26+: the ghost button draws its caret inside the system glass
 * (`GlassButtons`, 40pt circle, system press response), mounted ONLY while
 * visible or fading out so no idle `CADisplayLink` runs while hidden.
 */
const HERO_FADE_MS = 220;
const HERO_ENTER_MS = 200;
const SCROLL_BUTTON_SPRING_MS = 200;
/** The ↓ button's entrance: a short spring with no overshoot (damping ratio 1). */
const SCROLL_BUTTON_SPRING = { duration: SCROLL_BUTTON_SPRING_MS, dampingRatio: 1 } as const;
const SCROLL_BUTTON_SIZE = { width: 34, height: 34 } as const;
const SCROLL_BUTTON_HIT_SLOP = { top: 6, bottom: 6, left: 6, right: 6 } as const;
const SCROLL_BUTTON_WRAPPER = {
  position: 'absolute',
  left: 0,
  right: 0,
  bottom: '100%',
  paddingBottom: 12,
  alignItems: 'center',
  zIndex: 20,
} as const;

function ScrollToBottomButton({
  visible: visibleValue,
  reduceMotion,
  onPress,
}: {
  visible: SharedValue<number>;
  reduceMotion: boolean;
  onPress: () => void;
}) {
  const isLiquidGlass = useLiquidGlassAvailable();
  const progress = useSharedValue(visibleValue.value);
  // Conditionally mount the glass view ONLY while visible or fading out:
  // a permanently mounted `GlassView` at `opacity: 0` runs a permanent 120Hz
  // `CADisplayLink` loop on the iOS main thread (`GlassView.swift`).
  const [mounted, setMounted] = useState(() => visibleValue.value === 1);
  const [visible, setVisible] = useState(() => visibleValue.value === 1);

  useAnimatedReaction(
    () => visibleValue.value,
    (next, previous) => {
      if (next === previous) return;
      const fade = { duration: MOTION.duration.fast, easing: SCROLL_BUTTON_EASING };
      if (next === 1) {
        scheduleOnRN(setMounted, true);
        scheduleOnRN(setVisible, true);
        if (previous === null) {
          progress.value = 1;
        } else if (!reduceMotion) {
          progress.value = withSpring(1, SCROLL_BUTTON_SPRING);
        } else {
          progress.value = withTiming(1, fade);
        }
      } else {
        scheduleOnRN(setVisible, false);
        if (previous === null) {
          progress.value = 0;
          scheduleOnRN(setMounted, false);
        } else {
          progress.value = withTiming(0, fade, (finished) => {
            'worklet';
            if (finished && visibleValue.value === 0) {
              scheduleOnRN(setMounted, false);
            }
          });
        }
      }
    },
    [reduceMotion],
  );

  const style = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [{ scale: reduceMotion ? 1 : 0.94 + 0.06 * progress.value }],
  }));

  if (!mounted) return null;

  return (
    <View pointerEvents="box-none" style={SCROLL_BUTTON_WRAPPER}>
      <Reanimated.View
        pointerEvents={visible ? 'box-none' : 'none'}
        accessibilityElementsHidden={!visible}
        importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}
        style={style}
      >
        <GlassButtons radius={17}>
          <Button
            variant={isLiquidGlass ? 'ghost' : 'secondary'}
            size="icon"
            hitSlop={SCROLL_BUTTON_HIT_SLOP}
            style={SCROLL_BUTTON_SIZE}
            className={isLiquidGlass ? 'rounded-full' : 'rounded-full border border-border'}
            accessibilityLabel="Scroll to bottom"
            onPress={onPress}
          >
            <Icon as={ArrowDownIcon} size={16} className="text-foreground" />
          </Button>
        </GlassButtons>
      </Reanimated.View>
    </View>
  );
}

/**
 * FreshSessionHero — the Kortix symbol centred in the message area of a
 * chat with no messages yet. Same `ProjectHero` as ProjectHome, so a new
 * chat opens onto the surface the project home showed.
 */
function FreshSessionHero({
  opacity,
  visible,
}: {
  opacity: Animated.Value;
  visible: boolean;
}) {
  const reduceMotion = useReduceMotion();
  const translateY = useRef(new Animated.Value(reduceMotion ? 0 : 10)).current;

  useEffect(() => {
    if (!visible) return;
    if (reduceMotion) {
      translateY.setValue(0);
      return;
    }
    translateY.setValue(10);
    Animated.timing(translateY, {
      toValue: 0,
      duration: HERO_ENTER_MS,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [visible, reduceMotion, translateY]);

  return (
    <Animated.View
      pointerEvents="none"
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        alignItems: 'center',
        justifyContent: 'center',
        opacity,
      }}
    >
      <Animated.View style={reduceMotion ? undefined : { transform: [{ translateY }] }}>
        <ProjectHero />
      </Animated.View>
    </Animated.View>
  );
}
