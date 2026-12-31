/**
 * SessionTurn — one user message and the assistant's answer to it.
 *
 * Composition only, in the order of apps/web `session-chat.tsx`
 * `SessionTurnImpl` (turn root `space-y-2.5`):
 *
 *   1. user message
 *   (Text shimmer: a running burst's "Working · N steps" always sweeps; any other
 *   segment sweeps only when it is the LAST one, and the inline content only when
 *   there is no segments block; see `LoopMotionContext`. While the working
 *   turn is off screen (`onScreen` false) nothing sweeps and the dot matrix holds.)
 *   2. segments (`space-y-3`) — bursts (`ActivityBurst`: thinking, tool rows,
 *      file chips), standalone tools (`ToolPartRenderer`: deliverables,
 *      sub-agents, calls with a pending permission), and the reply text — for
 *      the whole stream, so the first tool call never remounts it (KRTX-1678)
 *      Settled, the work folds behind one "Worked for" row (`WorkRow`,
 *      KRTX-2113) that opens the activity sheet with the turn's steps and
 *      interim text (`showWork`); the work never expands inline. The
 *      deliverables and the final text stay below it.
 *   3. inline content (text + answered questions in natural order), or a
 *      slash-command reply in its card
 *   4. busy slot (`space-y-2`) — `SessionRetryDisplay` + `SessionBusyIndicator`
 *   5. turn error — `TurnErrorDisplay` (an abort renders nothing), then
 *      "Stopped by {name}" when another member stopped the turn
 *   6. change requests the turn opened — `SessionChangeRequests`, when not working
 *   7. action bar — Copy + turn details, whenever the turn is not working
 *
 * A compaction turn is one `CompactionMarker` (running / landed) or one
 * `CompactionFailedRow` — no user message, no body (web `isCompaction`
 * branch). Only the live turn (`SessionLogTurn.live`) reads the session
 * status, so only it can be working or show a retry.
 *
 * The turn is the SDK's block turn (`sessionLogTurns`). Which blocks land in
 * which section is decided by `lib/session/turn-body.ts` and the SDK's
 * `sessionLogTurnSegments`. The rows live beside this file: turn/* and tool/*.
 */

import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ReplyMediaContext } from '@/lib/files/reply-media';
import type { MediaItem } from '@/lib/files/media-items';
import { View } from 'react-native';
import { LoopMotionContext } from '@/components/kortix/text-shimmer';
import { Text } from '@/components/ui/text';
import { useColorScheme } from 'nativewind';
import type { AvatarPerson } from '@/lib/session/participants';
import {
  getPermissionForTool,
  getRetryInfo,
  getRetryMessage,
  sessionLogImageGenRuns,
  shouldShowToolPart,
  deriveTurnSources,
  showDrawnByImageGen,
  type SessionLogTurn,
  type ToolCallBlock,
  type TurnSource,
  workedForLabel,
} from '@kortix/sdk';
import { useSchedulingState } from '@kortix/sdk/react';
import { hasHeldSchedule } from '@/lib/session/scheduling-pause';
import { ConnectorHandoffContext } from './tool/shared/connector-handoff-context';
import type { PermissionRequest, QuestionRequest, SessionStatus } from '@/lib/session/types';
import type { Command } from '@/lib/session/runtime-data';
import { detectCommandFromText } from '@/lib/session/detect-command';
import {
  answeredQuestionCalls,
  commandPromptText,
  compactionTurnView,
  imageDigestsDrawnByImageGen,
  imagePathsDrawnByImageGen,
  mediaShownInTurn,
  inlineContentItems,
  isOpenTextBlock,
  liveTextBlockId,
  segmentInputBlocks,
  showTurnActions,
  showTurnBusyIndicator,
  standaloneCallIdsFor,
  toDisplayPath,
  turnBlocks,
  turnErrorIsAbort,
  turnErrorText,
  turnHasSteps,
  turnBodyLayout,
  turnResponse,
  textBlockRevealKey,
  turnSegments,
  turnWorkSplit,
  withoutRelayCalls,
  type TurnSegment,
} from '@/lib/session/turn-body';
import { turnDurationMs } from '@/lib/session/turn-meta';
import type { ChangeItem } from '@/lib/session/session-change-requests';
import { BUSY_RETRY_LABEL } from '@/lib/session/busy-status';
import { webSpace, type MessageAttachment, type QueuedPromptState } from '@/lib/session/user-message';
import { SessionBusyIndicator, SessionStartingRow, useTurnBusyStatus } from './session-busy-indicator';
import { SessionRetryDisplay, useRetrySecondsLeft } from './session-retry-display';
import { TurnErrorDisplay } from './SessionErrorBanner';
import {
  ImageGenDigestsContext,
  ImageGenPathsContext,
  ImageGenRunsContext,
  TurnLiveContext,
} from './tool/shared/infrastructure';
import { ToolPartRenderer, type PermissionReply } from './tool/tool-part-renderer';
import './tool/tools/register';
import { ActivityBurst } from './turn/activity-burst';
import { CommandOutputCard } from './turn/command-output';
import { CompactionFailedRow, CompactionMarker } from './turn/compaction-divider';
import { TextPartBlock } from './turn/text-part';
import { TurnActions } from './turn/turn-actions';
import { TurnStoppedBy } from './turn/turn-stopped-by';
import { SessionChangeRequests } from './SessionChangeRequests';
import { UserMessage, type SessionSourceAuthor, type UserMessageUploadStatus } from './turn/user-message';
import { WorkRow } from './turn/work-row';
import { burstView } from '@/lib/session/activity';
import { runWorkSheetSteps, workSheetSteps } from '@/lib/session/activity-sheet';
import { useActivitySheetStore } from '@/lib/session/activity-sheet-store';

/** Web turn root `space-y-2.5`. */
const TURN_STACK_GAP = webSpace(2.5);
/** Web segment / inline stacks `space-y-3`. */
const SEGMENT_STACK_GAP = webSpace(3);
const HIDDEN = { display: 'none' as const };
/** Web busy slot / answered-question list `space-y-2`. */
const SMALL_STACK_GAP = webSpace(2);
/** Centered date/time divider above a turn (12.5pt / 16pt, muted ink). */
const TURN_TIMESTAMP_STYLE = { fontSize: 12.5, lineHeight: 16 } as const;

/** One stable reference for every burst (`ActivityBurst` memo compares it). */
const displayPath = (path: string) => toDisplayPath(path);

// ─── SessionTurn ─────────────────────────────────────────────────────────────

interface SessionTurnProps {
  /**
   * The SDK's block turn. `turn.live` marks the session's working turn: only
   * it can be working, and only it reads the retry frame (web `isWorkingTurn`).
   */
  turn: SessionLogTurn;
  /** Only the live turn receives it; other turns get a stable default. */
  sessionStatus?: SessionStatus;
  /**
   * The working turn's answer is complete while prompts wait below it: draw no
   * busy row here (web `suppressBusyIndicator`); the transcript draws it.
   */
  suppressBusyIndicator?: boolean;
  /** Neutral acknowledgment on the locally sent turn, before any activity. */
  startingLabel?: string;
  /** The session the turn belongs to — tool rows read its permissions. */
  sessionId?: string;
  /** Pending permissions of the session (one stable store array). */
  permissions?: PermissionRequest[];
  pendingQuestions?: QuestionRequest[];
  agentNames?: string[];
  onFileMention?: (path: string) => void;
  onSessionMention?: (sessionId: string) => void;
  /** Answers a permission prompt under a tool row. Must be stable. */
  onPermissionReply?: (requestId: string, reply: PermissionReply) => void;
  commands?: Command[];
  /** User-message edit + queue state — see `UserMessage` in ./turn/user-message. */
  editingText?: string | null;
  editPending?: boolean;
  onEditStart?: (messageId: string, text: string) => void;
  onEditCancel?: () => void;
  onEditSend?: (messageId: string, text: string, kept: MessageAttachment[]) => void;
  rewindDisabled?: boolean;
  queueState?: QueuedPromptState | null;
  uploadStatus?: UserMessageUploadStatus;
  /** Who sent this turn's prompt. Set only in a session with two or more people. */
  sender?: AvatarPerson | null;
  /** Another Kortix session sent this prompt — see `UserMessage`. */
  sessionAuthor?: SessionSourceAuthor | null;
  /** The member who stopped this turn, when not the viewer (`turnStoppedBy`). */
  stoppedBy?: string | null;
  /**
   * False while the working turn is scrolled out of the list's viewport: its
   * shimmer and busy dot matrix hold still (KRTX-1638). Defaults to on screen.
   */
  onScreen?: boolean;
  /** The change requests this turn opened (`anchorChangeRequests`). One stable array per turn. */
  changeRequests?: readonly ChangeItem[];
  /** Opens the review sheet for one change request. Must be stable. */
  onOpenChangeRequest?: (id: string) => void;
  /** A run member's own change requests, by turn id: `changeRequests` above is this turn's. */
  changeRequestsOf?: (turnId: string) => readonly ChangeItem[] | undefined;
  /**
   * This turn answers an agent run (KRTX-4732): its row reads the run's label and folds the
   * reports and work of the run's turns (`runTurns`, then its own). Every answer of the run stays
   * in view under the row, in order. See `lib/session/agent-runs.ts`.
   */
  runLabel?: string;
  runTurns?: readonly SessionLogTurn[];
  /**
   * The run stands on this person's turn (KRTX-5377): the prompt, the run's row, then this turn's
   * answer and each report's answer in call order. `runTurns` are the reports after it.
   */
  runHosted?: boolean;
  /** Every agent this turn started has reported: its agent rows fold too. */
  foldStartedWork?: boolean;
  /**
   * A run's other turn, drawn by its anchor, with no row, busy slot or actions: `work` is its
   * report and work, inside the run fold; `answer` is its answer and error, under the run row.
   */
  runMember?: 'work' | 'answer';
  /** Centered date/time divider shown above this turn when a session day or 30m gap opens. */
  timestampLabel?: string;
  /** Full spoken date/time for VoiceOver / TalkBack when `timestampLabel` is shown. */
  timestampA11yLabel?: string;
}

const EMPTY_QUESTIONS: QuestionRequest[] = Object.freeze([]) as unknown as QuestionRequest[];
const EMPTY_PERMISSIONS: PermissionRequest[] = Object.freeze([]) as unknown as PermissionRequest[];
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const NO_MEDIA: readonly MediaItem[] = [];
const EMPTY_IMAGE_GEN_RUNS: ReadonlyMap<string, ToolCallBlock[]> = new Map();

function sameImageGenRuns(
  prev: ReadonlyMap<string, ToolCallBlock[]>,
  next: ReadonlyMap<string, ToolCallBlock[]>,
): boolean {
  if (prev === next) return true;
  if (prev.size !== next.size) return false;
  for (const [key, nextList] of next) {
    const prevList = prev.get(key);
    if (!prevList || prevList.length !== nextList.length) return false;
    for (let i = 0; i < nextList.length; i++) {
      if (prevList[i] !== nextList[i]) return false;
    }
  }
  return true;
}

/**
 * Isolated 1s countdown leaf: `useRetrySecondsLeft` runs a 1s interval, so
 * keeping it out of `SessionTurnImpl` stops retry ticks from re-rendering the
 * whole turn.
 */
const TurnRetryDisplay = React.memo(function TurnRetryDisplay({
  message,
  retryInfo,
}: {
  message: string;
  retryInfo: NonNullable<ReturnType<typeof getRetryInfo>>;
}) {
  const retrySecondsLeft = useRetrySecondsLeft(retryInfo);
  return (
    <SessionRetryDisplay
      message={message}
      attempt={retryInfo.attempt}
      secondsLeft={retrySecondsLeft}
      details={retryInfo.details}
    />
  );
});

/**
 * Isolated busy-status leaf: `useTurnBusyStatus` runs a 1s elapsed/stall clock,
 * so keeping it in a leaf component prevents 1s ticks from re-rendering the
 * turn's markdown and tool rows.
 */
const TurnBusyIndicator = React.memo(function TurnBusyIndicator({
  sessionId,
  blocks,
  working,
  hasAssistantContent,
  retryLabel,
}: {
  sessionId?: string;
  blocks: SessionLogTurn['blocks'];
  working: boolean;
  hasAssistantContent: boolean;
  retryLabel?: string;
}) {
  const { statusText, elapsedLabel } = useTurnBusyStatus({ blocks, working, hasAssistantContent });
  return (
    <SessionBusyIndicator
      sessionId={sessionId}
      statusText={statusText}
      elapsedLabel={elapsedLabel}
      retryLabel={retryLabel}
    />
  );
});

function SessionTurnImpl({
  turn,
  sessionStatus,
  suppressBusyIndicator = false,
  startingLabel,
  sessionId,
  permissions = EMPTY_PERMISSIONS,
  pendingQuestions = EMPTY_QUESTIONS,
  agentNames,
  onFileMention,
  onSessionMention,
  onPermissionReply,
  commands,
  editingText,
  editPending,
  onEditStart,
  onEditCancel,
  onEditSend,
  rewindDisabled,
  queueState,
  uploadStatus,
  sender,
  sessionAuthor,
  stoppedBy,
  onScreen = true,
  changeRequests,
  onOpenChangeRequest,
  changeRequestsOf,
  runLabel,
  runTurns,
  runHosted = false,
  foldStartedWork = false,
  runMember,
  timestampLabel,
  timestampA11yLabel,
}: SessionTurnProps) {
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  // Every reply block but reasoning, each call in its open shape.
  const blocks = turnBlocks(turn);

  // Web: `working = isWorkingTurn && sessionWorking`: the SDK's `live`. Any other turn is never working.
  const working = turn.live;
  // The pages this response read, for its sources button. A run's report turns
  // draw no bar of their own: their pages count on the host's (web: the same).
  const sources = useMemo(
    () =>
      working
        ? NO_SOURCES
        : deriveTurnSources(
            [blocks, ...(runTurns ?? []).map(turnBlocks)].flat().filter((block): block is ToolCallBlock => block.type === 'tool_call'),
          ),
    [working, blocks, runTurns],
  );

  const hasSteps = useMemo(() => turnHasSteps(blocks), [blocks]);
  const hasAssistantContent = turn.assistant.length > 0;

  const response = useMemo(
    () => turnResponse({ turn, blocks, working, hasSteps }),
    [turn, blocks, working, hasSteps],
  );

  // ── Answered questions ──
  const answeredQuestions = useMemo(() => {
    const pendingCallIds = new Set<string>();
    for (const question of pendingQuestions) {
      if (question.tool?.callID && (!sessionId || question.sessionID === sessionId)) {
        pendingCallIds.add(question.tool.callID);
      }
    }
    return answeredQuestionCalls(turn.assistant, pendingCallIds);
  }, [turn.assistant, pendingQuestions, sessionId]);
  const answeredById = useMemo(
    () => new Map(answeredQuestions.map((call) => [call.id, call])),
    [answeredQuestions],
  );
  const inlineItems = useMemo(() => inlineContentItems(blocks, answeredById), [blocks, answeredById]);
  const showInlineContent = !hasSteps && !!inlineItems;

  // ── Segments ──
  // Pending permissions and connector calls that ask the user to connect or
  // approve (COR-158) render as their own transcript rows, not in a burst.
  // A call that armed a schedule stands alone only while the project pauses its triggers.
  const scheduleProjectId = React.useContext(ConnectorHandoffContext)?.projectId ?? null;
  const heldSchedule = useMemo(() => hasHeldSchedule(blocks), [blocks]);
  const schedulingPaused = useSchedulingState(heldSchedule ? scheduleProjectId : null).data?.paused === true;
  const standaloneCallIds = useMemo(
    () => standaloneCallIdsFor(permissions, sessionId, blocks, schedulingPaused),
    [permissions, sessionId, blocks, schedulingPaused],
  );
  // Inside an agent run the agent's relays between colleagues (`send_message`) are noise.
  const inRun = !!runLabel || !!runMember;
  const segments = useMemo(() => {
    const all = turnSegments(segmentInputBlocks(blocks, answeredById, showInlineContent), standaloneCallIds);
    return inRun ? withoutRelayCalls(all) : all;
  }, [blocks, answeredById, showInlineContent, standaloneCallIds, inRun]);
  // KRTX-2933: only the part that can still grow streams. A reply that ended
  // while the session still reads busy renders at once.
  const streamingTextId = useMemo(
    () => (working ? liveTextBlockId(turn.assistant, segments) : undefined),
    [working, turn.assistant, segments],
  );
  // A `show` of an image this turn's `image_gen` already drew does not draw it again.
  // Keyed by its content so the context keeps one identity across stream frames.
  const imageGenPathsKey = useMemo(() => [...imagePathsDrawnByImageGen(segments)].join('\n'), [segments]);
  const imageGenPaths = useMemo(
    () => (imageGenPathsKey ? new Set(imageGenPathsKey.split('\n')) : EMPTY_STRING_SET),
    [imageGenPathsKey],
  );
  // R38: the same bytes at another path (a Drive copy) count too, by sha256.
  const imageGenDigestsKey = useMemo(() => [...imageDigestsDrawnByImageGen(segments)].join('\n'), [segments]);
  const imageGenDigests = useMemo(
    () => (imageGenDigestsKey ? new Set(imageGenDigestsKey.split('\n')) : EMPTY_STRING_SET),
    [imageGenDigestsKey],
  );
  // R38: consecutive image_gen deliverables draw as one grid at the first call, live and settled.
  // Structurally memoized: returns module-level EMPTY_IMAGE_GEN_RUNS when no
  // image-gen parts exist and preserves the previous Map when entries match so
  // ImageGenRunsContext never invalidates every 64ms streaming frame.
  const prevImageGenRunsRef = useRef<ReadonlyMap<string, ToolCallBlock[]>>(EMPTY_IMAGE_GEN_RUNS);
  const imageGenRuns = useMemo(() => {
    const computed = sessionLogImageGenRuns(segments, { paths: imageGenPaths, digests: imageGenDigests });
    if (computed.size === 0) {
      prevImageGenRunsRef.current = EMPTY_IMAGE_GEN_RUNS;
      return EMPTY_IMAGE_GEN_RUNS;
    }
    if (sameImageGenRuns(prevImageGenRunsRef.current, computed)) {
      return prevImageGenRunsRef.current;
    }
    prevImageGenRunsRef.current = computed;
    return computed;
  }, [segments, imageGenPaths, imageGenDigests]);
  // What the full view swipes through. Keyed like the paths above: one identity across stream frames.
  const replyMediaRef = useRef<readonly MediaItem[]>(NO_MEDIA);
  const replyMedia = useMemo(() => {
    const next = mediaShownInTurn(segments);
    const before = replyMediaRef.current;
    if (next.length !== before.length || next.some((item, i) => item.key !== before[i]!.key)) replyMediaRef.current = next;
    return replyMediaRef.current;
  }, [segments]);
  // KRTX-2113: settled, the work folds behind one "Worked for" row; `null` while working.
  // A run member draws no row of its own: the split only says which half it draws.
  const workSplit = useMemo(
    () => turnWorkSplit(segments, working, foldStartedWork),
    [segments, working, foldStartedWork],
  );
  const hasVisibleBurst = useMemo(
    () =>
      working &&
      segments.some(
        (seg, i) => seg.kind === 'burst' && !burstView(seg.blocks, true, i === segments.length - 1).hidden,
      ),
    [working, segments],
  );
  const hasStreamingText = useMemo(
    () =>
      working &&
      (streamingTextId !== undefined ||
        segments.some((seg) => seg.kind === 'text' && Boolean(seg.block.text.trim())) ||
        Boolean(inlineItems?.some((item) => item.type === 'text' && Boolean(item.block.text.trim())))),
    [working, streamingTextId, segments, inlineItems],
  );
  const durationMs = useMemo(() => (workSplit ? turnDurationMs(turn) : null), [workSplit, turn]);
  const workSegments = useMemo(() => new Set<TurnSegment>(workSplit?.work ?? []), [workSplit]);
  const openWorkSheet = useCallback(() => {
    if (!workSplit) return;
    useActivitySheetStore.getState().showWork(
      workSheetSteps(workSplit.work),
      { sessionId, turnLive: false, onOpenFile: onFileMention, toDisplayPath: displayPath, onPermissionReply },
      workedForLabel(durationMs),
    );
  }, [workSplit, sessionId, onFileMention, onPermissionReply, durationMs]);
  const openRunWorkSheet = useCallback(() => {
    if (!runLabel) return;
    const steps = runWorkSheetSteps(workSplit?.work, runTurns, runHosted);
    if (steps.length === 0) return;
    useActivitySheetStore.getState().showWork(
      steps,
      { sessionId, turnLive: false, onOpenFile: onFileMention, toDisplayPath: displayPath, onPermissionReply },
      runLabel,
    );
  }, [runLabel, workSplit, runTurns, runHosted, sessionId, onFileMention, onPermissionReply]);
  // A turn seen live keeps its (now hidden) work mounted, so nothing remounts at settle.
  const [workWasMounted, setWorkWasMounted] = useState(working);
  useLayoutEffect(() => {
    if (!workWasMounted && working) setWorkWasMounted(true);
  }, [workWasMounted, working]);
  const workMounted = workWasMounted || working;

  // ── Errors, retry, status ──
  const turnError = useMemo(() => turnErrorText(turn), [turn]);
  const errorIsAbort = useMemo(() => turnErrorIsAbort(turn), [turn]);
  const errorDetails = turn.error?.details;
  // The retry frame belongs to the WORKING turn (web session-chat.tsx).
  const retryInfo = useMemo(
    () => (working ? getRetryInfo(sessionStatus) : undefined),
    [sessionStatus, working],
  );
  const retryMessage = useMemo(
    () => (working ? getRetryMessage(sessionStatus) : undefined),
    [sessionStatus, working],
  );

  const costInfo = working ? undefined : (turn.cost ?? undefined);

  // ── Slash command ──
  const commandForTurn = useMemo(() => {
    const prompt = commandPromptText(turn.user.blocks);
    return prompt ? detectCommandFromText(prompt, commands) : undefined;
  }, [turn.user.blocks, commands]);

  /** Copy writes every inline text part when the inline content renders. */
  const copyText = useMemo(() => {
    if (!inlineItems) return response;
    return inlineItems
      .flatMap((item) => (item.type === 'text' && item.block.text.trim() ? [item.block.text.trim()] : []))
      .join('\n\n');
  }, [inlineItems, response]);

  // A long run whose prompt is not loaded has a stand-in prompt with no parts:
  // render its replies without a prompt bubble.
  const userMessage = turn.partial ? null : (
    <UserMessage
      turn={turn}
      isDark={isDark}
      agentNames={agentNames}
      onFileMention={onFileMention}
      onSessionMention={onSessionMention}
      commands={commands}
      editingText={editingText}
      editPending={editPending}
      onEditStart={onEditStart}
      onEditCancel={onEditCancel}
      onEditSend={onEditSend}
      rewindDisabled={rewindDisabled}
      queueState={queueState}
      uploadStatus={uploadStatus}
      sender={sender}
      sessionAuthor={sessionAuthor}
    />
  );

  const timestampDivider =
    !runMember && timestampLabel ? (
      <View className="items-center py-2">
        <Text
          accessibilityRole="header"
          accessibilityLabel={timestampA11yLabel ?? timestampLabel}
          className="font-roobert-medium text-muted-foreground"
          style={TURN_TIMESTAMP_STYLE}
          maxFontSizeMultiplier={1.25}
        >
          {timestampLabel}
        </Text>
      </View>
    ) : null;

  // ── Shell mode: the one shell call is the whole answer ──
  const shellCall = turn.shell;
  if (shellCall) {
    return (
      <View style={{ gap: TURN_STACK_GAP }}>
        {timestampDivider}
        {userMessage}
        <TurnLiveContext.Provider value={working}>
          <View className="px-4" style={{ gap: webSpace(1) }}>
            <ToolPartRenderer
              call={shellCall}
              sessionId={sessionId}
              permission={getPermissionForTool(permissions, shellCall.call_id)}
              onPermissionReply={onPermissionReply}
              defaultOpen
            />
            {turnError ? (
              <TurnErrorDisplay
                errorText={turnError}
                errorDetails={errorDetails}
                isAbort={errorIsAbort}
                style={{ marginTop: webSpace(2) }}
              />
            ) : null}
            {!working && stoppedBy ? <TurnStoppedBy name={stoppedBy} /> : null}
          </View>
        </TurnLiveContext.Provider>
      </View>
    );
  }

  // ── Compaction: the marker, or the failed row, IS the whole turn ──
  if (turn.compaction) {
    // The summary is folded onto the marker: a reply text, else the compaction block's own summary.
    const summary = response || turn.compaction.block?.summary || '';
    const view = compactionTurnView({
      working,
      compaction: turn.compaction,
      response: summary,
      turnError,
      turnErrorIsAbort: errorIsAbort,
    });
    return (
      <View className="px-4">
        {view.kind === 'marker' ? (
          // Mobile has no side panel, so the summary expands inline.
          <CompactionMarker running={view.running} summary={summary} />
        ) : (
          <CompactionFailedRow error={view.error} isAbort={view.isAbort} />
        )}
      </View>
    );
  }

  // Native keeps reasoning out of the steps, but its real activity line still
  // replaces Starting on the first received reasoning block.
  const starting = !!startingLabel && !hasSteps && !response.trim() && !inlineItems?.length &&
    !retryInfo && !turnError && !runLabel && !turn.blocks.some((block) => block.type === 'reasoning');
  const body: React.ReactNode[] = starting
    ? [<SessionStartingRow key="starting" label={startingLabel} />]
    : [];
  const layout = turnBodyLayout({
    working,
    hasSteps,
    hasAssistantContent,
    showInlineContent,
    isCommand: !!commandForTurn && commandForTurn.source !== 'skill',
  });

  // 2. Segments
  if (layout.segments && segments.length > 0) {
    const renderSegment = (segment: TurnSegment, inFold = false) => {
      // Trailing is structural (`burstIsRunning` keeps the trailing burst
      // running between calls); only loop motion follows the viewport.
      // A running burst's "Working · N steps" always sweeps on screen
      // (Jay); any other segment sweeps only when it is the trailing one.
      const trailing = segment === segments[segments.length - 1];
      const shimmerSegment = onScreen && trailing;
      if (segment.kind === 'burst') {
        return (
          <LoopMotionContext.Provider key={`burst-${segment.blocks[0]?.id ?? 'empty'}`} value={onScreen}>
            <ActivityBurst
              segment={segment}
              turnLive={working}
              isTrailing={trailing}
              sessionId={sessionId}
              onOpenFile={onFileMention}
              toDisplayPath={displayPath}
              onPermissionReply={onPermissionReply}
              inFold={inFold}
            />
          </LoopMotionContext.Provider>
        );
      }
      if (segment.kind === 'standalone') {
        if (!shouldShowToolPart(segment.block)) return null;
        // A `show` whose every file is an image drawn above renders nothing, not even the row.
        if (showDrawnByImageGen(segment.block, imageGenPaths, imageGenDigests)) return null;
        // A later call of an image_gen run draws in the first call's grid (R38).
        const run = imageGenRuns.get(segment.block.id);
        if (run && run[0] !== segment.block) return null;
        return (
          <LoopMotionContext.Provider key={segment.block.id} value={shimmerSegment}>
            <ToolPartRenderer
              call={segment.block}
              sessionId={sessionId}
              permission={getPermissionForTool(permissions, segment.block.call_id)}
              onPermissionReply={onPermissionReply}
            />
          </LoopMotionContext.Provider>
        );
      }
      // Text renders here for the whole stream (`turnBodyLayout`).
      if (layout.text !== 'segments') return null;
      const text = segment.block.text.trim();
      if (!text) return null;
      return (
        <TextPartBlock
          key={segment.block.id}
          text={text}
          isDark={isDark}
          isStreaming={segment.block.id === streamingTextId}
          revealKey={textBlockRevealKey(turn.assistant, segment.block.id)}
        />
      );
    };
    // Settled with work (KRTX-2113): the row joins the list at the top and the
    // work is hidden in place. Every segment keeps its wrapper and position in
    // both states, so nothing remounts at settle or on a toggle, and an opened
    // row reads in call order: the work between the cards and the text it led
    // to. The inline and command layouts keep today's render.
    const split = layout.text === 'segments' ? workSplit : null;
    body.push(
      <TurnLiveContext.Provider key="segments" value={working}>
       <ImageGenPathsContext.Provider value={imageGenPaths}>
       <ImageGenDigestsContext.Provider value={imageGenDigests}>
       <ImageGenRunsContext.Provider value={imageGenRuns}>
       <ReplyMediaContext.Provider value={replyMedia}>
        <View style={{ gap: SEGMENT_STACK_GAP }}>
          {split && !runLabel && !runMember && (
            <WorkRow key="work" durationMs={durationMs} onPress={openWorkSheet} />
          )}
          {segments.map((segment) => {
            const isWork = split !== null && workSegments.has(segment);
            if (runMember === 'answer' && isWork) return null;
            // The work half draws only work: a member with no fold (`split` null) draws its answer half only.
            if (runMember === 'work' && !isWork) return null;
            if (isWork && !workMounted && !runMember) return null;
            const node = renderSegment(segment, isWork);
            if (!React.isValidElement(node)) return null;
            // `display: none` takes no `gap`, so a folded turn has no blank rows.
            // The work stays hidden: the "Worked for" row shows it in the activity sheet.
            return (
              <View key={node.key} style={isWork && !runMember ? HIDDEN : undefined}>
                {node}
              </View>
            );
          })}
        </View>
       </ReplyMediaContext.Provider>
       </ImageGenRunsContext.Provider>
       </ImageGenDigestsContext.Provider>
       </ImageGenPathsContext.Provider>
      </TurnLiveContext.Provider>,
    );
  }

  // 3. Response / inline content
  // A slash-command reply streams in its card with the chrome off. The
  // streaming and the finished card share the key "response", so the reply
  // keeps its views when the turn ends instead of remounting.
  // A pi skill answers like any chat turn: no command card.
  if (layout.text === 'response' && commandForTurn && commandForTurn.source !== 'skill' && response) {
    body.push(
      <CommandOutputCard key="response" name={commandForTurn.name} chrome={!working}>
        <TextPartBlock text={response} isDark={isDark} isStreaming={working} revealKey={`${turn.id}:response`} />
      </CommandOutputCard>,
    );
  }
  if (showInlineContent && inlineItems) {
    let lastTextIndex = -1;
    if (working) {
      for (let i = inlineItems.length - 1; i >= 0; i--) {
        if (inlineItems[i].type === 'text') {
          lastTextIndex = i;
          break;
        }
      }
    }
    // Inline tools sweep only when no segments block already owns the turn's shimmer.
    const inlineShimmer = onScreen && body.length === 0;
    body.push(
      <LoopMotionContext.Provider key="inline" value={inlineShimmer}>
        <View style={{ gap: SEGMENT_STACK_GAP }}>
          {inlineItems.map((item, index) => {
            if (item.type === 'text') {
              const streaming = index === lastTextIndex && isOpenTextBlock(turn.assistant, item.block.id);
              const text = streaming ? item.block.text : item.block.text.trim();
              return (
                <TextPartBlock
                  key={item.id}
                  text={text}
                  isDark={isDark}
                  isStreaming={streaming}
                  revealKey={textBlockRevealKey(turn.assistant, item.block.id)}
                />
              );
            }
            return <ToolPartRenderer key={item.id} call={item.call} sessionId={sessionId} turnLive={working} />;
          })}
        </View>
      </LoopMotionContext.Provider>,
    );
  } else {
    if (!hasSteps && !working && answeredQuestions.length > 0) {
      body.push(
        <View key="answered" style={{ marginTop: SEGMENT_STACK_GAP, gap: SMALL_STACK_GAP }}>
          {answeredQuestions.map((call) => (
            <ToolPartRenderer key={call.id} call={call} sessionId={sessionId} turnLive={false} />
          ))}
        </View>,
      );
    }
  }

  // 4. Busy slot — retry display, or the quiet fallback line before steps/text start
  if (
    !starting && runMember !== 'work' &&
    showTurnBusyIndicator({
      working: working && !suppressBusyIndicator,
      hasError: !!turnError,
      isRetrying: !!retryInfo,
      hasVisibleBurst,
      hasStreamingText,
    })
  ) {
    body.push(
      <View key="busy" style={{ gap: SMALL_STACK_GAP }}>
        {retryInfo && retryMessage ? <TurnRetryDisplay message={retryMessage} retryInfo={retryInfo} /> : null}
        <LoopMotionContext.Provider value={onScreen}>
          <TurnBusyIndicator
            sessionId={sessionId}
            blocks={turn.blocks}
            working={working}
            hasAssistantContent={hasAssistantContent}
            retryLabel={retryInfo ? BUSY_RETRY_LABEL : undefined}
          />
        </LoopMotionContext.Provider>
      </View>,
    );
  }

  // 5. Error — not gated on `working`, as on web; an abort renders nothing
  if (turnError) {
    body.push(
      <TurnErrorDisplay key="error" errorText={turnError} errorDetails={errorDetails} isAbort={errorIsAbort} />,
    );
  }
  // Who stopped the turn, once it has ended. The viewer's own stop is silent.
  if (!working && stoppedBy) {
    body.push(<TurnStoppedBy key="stopped-by" name={stoppedBy} />);
  }

  // 6. Change requests — what this turn left behind (web `TurnOutcomes`).
  // Gated on `!working` as on web: an outcome is a settled fact.
  if (runMember !== 'work' && !working && changeRequests && changeRequests.length > 0 && onOpenChangeRequest) {
    body.push(<SessionChangeRequests key="change-requests" items={changeRequests} onOpen={onOpenChangeRequest} />);
  }

  // 7. Action bar — one per run, once no report of it still works. A hosted run's bar sits under
  // its last answer and copies that answer.
  const runWorking = !!runHosted && !!runTurns?.some((member) => member.live);
  if (!runMember && !runWorking && showTurnActions({ working })) {
    const lastAnswer = runHosted ? runTurns?.map((member) => member.response?.text.trim() ?? '').findLast(Boolean) : undefined;
    body.push(<TurnActions key="actions" turn={turn} response={lastAnswer || copyText} costInfo={costInfo} sources={sources} />);
  }

  // A run member (KRTX-4732): its report and work in the anchor's fold, or its answer under the row.
  if (runMember === 'work') {
    const work = body.filter((node) => React.isValidElement(node) && node.key === 'segments');
    return (
      <View style={{ gap: TURN_STACK_GAP }}>
        {userMessage}
        {work.length > 0 ? <View className="px-4">{work}</View> : null}
      </View>
    );
  }
  if (runMember === 'answer') {
    return body.length > 0 ? (
      <View className="px-4" style={{ gap: TURN_STACK_GAP }}>
        {body}
      </View>
    ) : null;
  }

  const runFold = !!runLabel;
  const row = runFold ? (
    <View className="px-4">
      <WorkRow label={runLabel} durationMs={null} onPress={openRunWorkSheet} />
    </View>
  ) : null;
  const member = (part: 'work' | 'answer', turnOfRun: SessionLogTurn) => (
    <SessionTurn
      key={`${part}-${turnOfRun.id}`}
      turn={turnOfRun}
      runMember={part}
      sessionStatus={turnOfRun.live ? sessionStatus : undefined}
      suppressBusyIndicator={turnOfRun.live && suppressBusyIndicator}
      onScreen={onScreen}
      changeRequests={part === 'answer' ? changeRequestsOf?.(turnOfRun.id) : undefined}
      onOpenChangeRequest={onOpenChangeRequest}
      sessionId={sessionId}
      permissions={permissions}
      pendingQuestions={pendingQuestions}
      agentNames={agentNames}
      onFileMention={onFileMention}
      onSessionMention={onSessionMention}
      onPermissionReply={onPermissionReply}
      commands={commands}
    />
  );

  // A run hosted on this person's turn (KRTX-5377): the prompt, the run's one row (which opens the
  // activity stepper sheet with the host and settled report steps), this turn's answer, then each
  // report's answer in call order. A report still being answered keeps its notice, live work and
  // busy line visible inline. The busy line and the one action bar close the run.
  if (runFold && runHosted) {
    const tail = (node: React.ReactNode) => React.isValidElement(node) && (node.key === 'busy' || node.key === 'actions');
    const own = body.filter((node) => !tail(node));
    const end = body.filter(tail);
    return (
      <View style={{ gap: TURN_STACK_GAP }}>
        {timestampDivider}
        {userMessage}
        {row}
        {own.length > 0 ? (
          <View className="px-4" style={{ gap: TURN_STACK_GAP }}>
            {own}
          </View>
        ) : null}
        {runTurns?.map((report) => (
          <React.Fragment key={report.id}>
            {report.live ? <View style={RUN_STACK}>{member('work', report)}</View> : null}
            {member('answer', report)}
          </React.Fragment>
        ))}
        {end.length > 0 ? (
          <View className="px-4" style={{ gap: TURN_STACK_GAP }}>
            {end}
          </View>
        ) : null}
      </View>
    );
  }

  // A run left on its own anchor, a report turn with no prompt before it (KRTX-4732): one row
  // (opening the activity stepper sheet), then every answer of the run. While the turn works, its
  // own report stays in view.
  const noticeInFold = runFold && !working;
  const answers = runFold ? runTurns?.map((report) => member('answer', report)) : null;

  return (
    <View style={{ gap: TURN_STACK_GAP }}>
      {timestampDivider}
      {row}
      {noticeInFold ? null : userMessage}
      {answers}
      {body.length > 0 ? (
        <View className="px-4" style={{ gap: TURN_STACK_GAP }}>
          {body}
        </View>
      ) : null}
    </View>
  );
}

const RUN_STACK = { gap: TURN_STACK_GAP };

/** A working turn shows no sources yet. */
const NO_SOURCES: readonly TurnSource[] = [];

export const SessionTurn = React.memo(SessionTurnImpl);
