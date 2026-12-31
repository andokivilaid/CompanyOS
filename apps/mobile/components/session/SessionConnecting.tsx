/**
 * SessionConnecting — the session page while its sandbox starts.
 *
 * Loading looks like the thread it becomes (Jay, 2026-09-24): `ProjectScreen`
 * renders the thread header (floating menu button + the session title) beside
 * it, and this view draws the rest of the page — the user's first message
 * and its files where the thread shows them, an inline connection status beneath it,
 * and the composer at the bottom, disabled until the thread replaces
 * this view. No step checklist, no timer, no Cancel bar.
 *
 * When the session cannot open, `SessionIssueCard` says why in plain words, with
 * the way on and a way back to project home, centred in the page, with no
 * composer (Jay, 2026-10-02: nothing can be sent). The raw cause goes to the log.
 *
 * With a SAVED COPY (`thread`: the copy this device kept, then the server's;
 * `hooks/useSavedCopy.ts`) the view is the thread itself: its turns,
 * read-only, without routine infrastructure notices above the composer.
 * The loader is gone — the conversation is the content. A failure takes
 * the composer's slot here too, so the thread stays readable, the rule the web
 * follows: a readable conversation is never replaced by a card.
 *
 * A conversation the saved copy proves EMPTY (`empty`) has nothing to wait
 * for: no loader, only the composer.
 *
 * The composer is disabled until the thread replaces this view: no typing,
 * no keyboard (Jay, 2026-10-02). A waking composer that took text had no agent
 * chip, no attach, no keyboard avoidance, and a dead send button.
 *
 * While the session waits on its sandbox image (`imageStep`, `/start`'s
 * `boot.image`), the status card names that step and counts the time since it
 * began, in every layout: a first image build takes minutes, and a bare loader
 * for that long reads as a hang (Marko, 2026-11-02). It is the one timer here.
 */

import { useAuthContext } from '@/contexts/AuthContext';
import { haptics } from '@/lib/haptics';
import { SessionFileScope, useOpenSessionFile } from './SessionFileScope';
import React from 'react';
import { FlatList, Platform, ScrollView, View, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native';
import { FirstLine } from '@/components/kortix/first-line';
import { useTranslation } from 'react-i18next';
import {
  sessionLogTurns,
  type SessionLogThread,
  type SessionLogTurn,
  type SessionMessageAuthors,
  type SessionParticipants,
} from '@kortix/sdk';
import { useAnswerSessionAsk, useNow, useSessionLogOlder, useSessionNeedsYou } from '@kortix/sdk/react';
import { useColorScheme } from 'nativewind';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/ui/text';
import { COMPOSER_CARD_CLASS, Composer } from '@/components/kortix/composer';
import { FLOATING_MENU_CLEARANCE } from '@/components/session/FloatingMenuButton';
import { ComposerBottomFade, composerSafeAreaPadding } from '@/components/session/composer-bottom-fade';
import { AttachmentTile } from '@/components/session/attachment-tile';
import { MessageBody, UserMessageBubble } from '@/components/session/turn/user-message';
import { SessionTurn } from '@/components/session/SessionTurn';
import { OlderMessagesButton } from '@/components/session/older-messages-button';
import { SessionIssueCard } from '@/components/session/SessionIssueCard';
import { PermissionPromptCard } from '@/components/session/PermissionPromptCard';
import { SessionAccessPrompt } from '@/components/session/SessionAccessPrompt';
import type { PermissionReply } from '@/components/session/tool/tool-part-renderer';
import { accessAsksFrom, mergePendingPermissions, parkedAskIdMap } from '@/lib/session/permission-prompt';
import { SessionStartingRow } from '@/components/session/session-busy-indicator';
import { ToolFilePreviewHost } from '@/components/session/tool/shared/navigation';
import { ActivitySheetHost } from '@/components/session/turn/activity-sheet';
import { ConnectorHandoffContext } from '@/components/session/tool/shared/connector-handoff-context';
import { AT_END_PX, LIST_END_GAP, turnTopGap, waitForMomentumEnd } from '@/lib/session/auto-scroll';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';
import type { AttachedFile } from '@/lib/session/attachments';
import { isPreviewableImage } from '@/lib/session/attachment-tile';
import { splitPastedContent } from '@kortix/shared';
import { openPastedText } from '@/stores/pasted-text-store';
import { webSpace } from '@/lib/session/user-message';
import { useSessionMessageAuthors, useSessionParticipants } from '@/lib/projects/hooks';
import { hasMultipleMemberAuthors, messageAvatarPerson } from '@/lib/session/participants';
import { recordTimeMs } from '@/lib/session/turn-meta';
import { resolveTurnTimestampLocale, turnTimestampMap } from '@/lib/session/turn-timestamps';
import { turnStoppedBy } from '@/lib/session/turn-stop';
import { openFromEnd, placeOffset } from '@/lib/session/reading-place';
import { OPENS_AT_END, useTailTurns } from './use-tail-turns';
import { uncoverNextPage } from '@/lib/session/next-page';
import type { SessionConnectError } from '@/lib/session/session-issue';
import { formatImageElapsed, type SessionImageStep } from '@/lib/session/connect-step';

/**
 * Fast boot states (`resolving`, `serving_last_ready`, `waiting_for_provider`)
 * finish in a few seconds during normal session creation. Only show the
 * `ImageStatus` card immediately for genuine multi-minute build/pull states,
 * or once a fast state has actually lingered past this grace window.
 */
const IMAGE_STATUS_GRACE_MS = 6_000;
const SLOW_IMAGE_STATES = new Set<string>(['waiting_for_build', 'building', 'copying_to_region']);

export function shouldShowImageStatus(step: SessionImageStep | null | undefined, nowMs: number): boolean {
  if (!step) return false;
  if (SLOW_IMAGE_STATES.has(step.state)) return true;
  const startedAt = Date.parse(step.since);
  if (!Number.isFinite(startedAt)) return false;
  return nowMs - startedAt >= IMAGE_STATUS_GRACE_MS;
}

/** The first prompt has no session mentions yet. */
const NO_SESSIONS: { id: string; title: string }[] = [];
const noop = () => {};
const MAINTAIN_FIRST_VISIBLE = { minIndexForVisible: 0 };

export function SessionConnecting({
  firstMessage,
  firstFiles,
  error,
  imageStep = null,
  onCancel,
  onRetry,
  onRestart,
  canManageLifecycle = true,
  restarting,
  showStatus = true,
  thread,
  sessionId,
  empty = false,
  projectId,
  projectSessionId,
}: {
  /** The user's just-sent first message (a fresh send from project home), shown as the thread shows it. */
  firstMessage?: string;
  /** The files sent with that first message, drawn as the thread draws them: tiles above the bubble. */
  firstFiles?: AttachedFile[];
  /** When set, the centre shows the failure instead of the loader. */
  error?: SessionConnectError | null;
  /** The sandbox image step the session waits on, for the status card. */
  imageStep?: SessionImageStep | null;
  /** Leaves the failed start and returns to project home. */
  onCancel: () => void;
  /** The connection was lost, not the session: open it again without a restart. */
  onRetry?: () => void;
  onRestart?: () => void;
  /** Whether the current viewer may restart/recover the session (`can_manage_lifecycle !== false`). */
  canManageLifecycle?: boolean;
  restarting?: boolean;
  /**
   * Draw the inline status. Hidden while the project drawer covers the view.
   */
  showStatus?: boolean;
  /** The session's saved copy, shown as the thread while the computer wakes. */
  thread?: SessionLogThread;
  /** The runtime session the saved copy belongs to; tool rows read it. */
  sessionId?: string;
  /** The saved copy proves the conversation empty: nothing to wait for. */
  empty?: boolean;
  /**
   * The project session, for the shared-session senders. Read here, not only
   * in `SessionPage`: the saved copy shows while the computer wakes, and its
   * prompts carry their avatars from the first frame. The live page reuses
   * the cached answer.
   */
  projectId?: string;
  projectSessionId?: string;
}) {
  const { colorScheme } = useColorScheme();
  const { user } = useAuthContext();
  const participants = useSessionParticipants(projectId, projectSessionId).data;
  const messageAuthors = useSessionMessageAuthors(projectId, projectSessionId).data;
  const isDark = colorScheme === 'dark';
  const insets = useSafeAreaInsets();
  const { t } = useTranslation();
  const now = useNow();
  const visibleImageStep = shouldShowImageStatus(imageStep, now) ? imageStep : null;
  // The floating composer area's height: the content above rests over it.
  // This session is on screen: the drawer's cover can come down.
  React.useEffect(() => {
    uncoverNextPage();
  }, [projectSessionId]);
  const [bottomHeight, setBottomHeight] = React.useState(0);
  const files = firstFiles ?? [];
  // The home send carries pastes inline: tiles here, the typed words in the bubble.
  const firstPrompt = React.useMemo(() => splitPastedContent(firstMessage ?? ''), [firstMessage]);
  const hasFiles = files.length > 0 || firstPrompt.pastes.length > 0;
  const turns = React.useMemo(() => (thread ? sessionLogTurns(thread) : []), [thread]);

  if (turns.length > 0) {
    return (
      <SessionFileScope projectId={projectId} sessionId={projectSessionId} userId={user?.id}>
        <SavedThread
          turns={turns}
          projectId={projectId}
          projectSessionId={projectSessionId}
          sessionId={sessionId}
          imageStep={visibleImageStep}
          error={error}
          onCancel={onCancel}
          onRetry={onRetry}
          onRestart={onRestart}
          canManageLifecycle={canManageLifecycle}
          restarting={restarting}
          participants={participants}
          messageAuthors={messageAuthors}
        />
      </SessionFileScope>
    );
  }

  if (empty && !error && !hasFiles && !firstMessage) {
    return (
      <View style={{ flex: 1 }} className="bg-background">
        <FloatingComposerArea>
          {visibleImageStep ? <ImageStatus step={visibleImageStep} /> : null}
          <View className="px-4 pb-3 pt-1">
            <WakingComposer />
          </View>
        </FloatingComposerArea>
      </View>
    );
  }

  return (
    <View style={{ flex: 1 }} className="bg-background">
      {/* The thread's list area: the first message under the header, the
          loader (or the failure) centred in what is left. */}
      <View
        style={{ flex: 1, paddingTop: insets.top + FLOATING_MENU_CLEARANCE, paddingBottom: error ? 0 : bottomHeight }}
        className="px-4">
        {/* The thread's user message (`turn/user-message.tsx`): one
            right-aligned column capped at 80%, files above the bubble. */}
        {hasFiles || firstMessage ? (
          <View className="items-end self-end" style={{ maxWidth: '80%', gap: webSpace(2) }}>
            {hasFiles ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                className="flex-grow-0"
                contentContainerStyle={{ gap: webSpace(2) }}>
                {firstPrompt.pastes.map((paste) => (
                  <AttachmentTile
                    key={`pasted:${paste.id}`}
                    filename="Pasted text"
                    preview={paste.text}
                    onPress={() => openPastedText(paste)}
                  />
                ))}
                {files.map((file, index) => (
                  <AttachmentTile
                    key={`${file.uri}-${index}`}
                    filename={file.name}
                    mime={file.mimeType}
                    imageSource={
                      file.isImage && isPreviewableImage(file.name, file.mimeType) ? { uri: file.uri } : undefined
                    }
                  />
                ))}
              </ScrollView>
            ) : null}
            {firstPrompt.text ? (
              <UserMessageBubble isDark={isDark}>
                <MessageBody text={firstPrompt.text} sessions={NO_SESSIONS} />
              </UserMessageBubble>
            ) : null}
          </View>
        ) : null}
        {error ? (
          <View style={{ flex: 1 }} className="justify-center">
            <SessionIssueCard
              issue={error.issue}
              layout="page"
              onRetry={onRetry}
              onRestart={onRestart}
              onBack={onCancel}
              busy={restarting}
              canManage={canManageLifecycle}
              sessionId={sessionId}
            />
          </View>
        ) : showStatus && (firstMessage || hasFiles) ? (
          <View style={{ marginTop: webSpace(2.5) }}>
            <SessionStartingRow label={t('bots.chat.starting')} />
          </View>
        ) : null}
      </View>

      {/* The thread's composer, floating where `SessionPage` puts it
          (`px-4 pb-3 pt-1` above the safe area). Disabled: there is no
          runtime to send to yet. None under a failure: nothing can be sent. */}
      {error ? (
        <View style={{ height: insets.bottom }} />
      ) : (
        <FloatingComposerArea onHeight={setBottomHeight}>
          {showStatus && visibleImageStep ? <ImageStatus step={visibleImageStep} /> : null}
          <View className="px-4 pb-3 pt-1">
            <WakingComposer />
          </View>
        </FloatingComposerArea>
      )}
    </View>
  );
}

/**
 * The composer area, floating over the thread as in `SessionPage`: absolute at
 * the bottom, over the composer fade, so the thread runs to the screen edge.
 * Taps reach the thread everywhere but on the cards. Reports its height so the
 * thread's end can rest above it.
 */
function FloatingComposerArea({ children, onHeight }: { children: React.ReactNode; onHeight?: (height: number) => void }) {
  const insets = useSafeAreaInsets();
  const { colorScheme } = useColorScheme();
  return (
    <>
      <ComposerBottomFade
        testID="waking-composer-fade"
        background={THEME[colorScheme === 'dark' ? 'dark' : 'light'].background}
        bottomInset={insets.bottom}
      />
      <View
        testID="waking-composer-area"
        pointerEvents="box-none"
        // The thread's rule (KRTX-2930): the card rests on the safe-area line.
        style={{ position: 'absolute', right: 0, bottom: 0, left: 0, paddingBottom: composerSafeAreaPadding(insets.bottom) }}
        onLayout={onHeight ? (event) => onHeight(event.nativeEvent.layout.height) : undefined}>
        {children}
      </View>
    </>
  );
}

/** The composer while the computer wakes: disabled, there is no runtime to send to yet. */
function WakingComposer() {
  return <Composer collapsible value="" onChangeText={noop} onSubmit={noop} disabled onAttach={noop} />;
}

/**
 * The sandbox image step: the composer card, dot and inset, with a title,
 * the step's own line and the time since it began. The image name is left
 * out: a provider snapshot name tells a phone user nothing.
 */
export function ImageStatus({ step }: { step: SessionImageStep }) {
  const { t } = useTranslation();
  const now = useNow();
  const line = t(`sessionImage.states.${step.state}`);
  const yellow = THEME.accent[useTone()].yellow;
  return (
    <View className="px-4 pb-2" accessibilityLiveRegion="polite" testID="session-image-status">
      <View className={COMPOSER_CARD_CLASS}>
        <View className="flex-row items-start gap-2.5 px-2 py-1">
          <FirstLine lineHeight={20}>
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: yellow }} />
          </FirstLine>
          <View className="flex-1" accessible accessibilityLabel={`${t('sessionImage.title')}. ${line}`}>
            <View className="flex-row items-baseline justify-between gap-3">
              <Text variant="small" className="flex-1 leading-5">
                {t('sessionImage.title')}
              </Text>
              <Text variant="muted" className="leading-5 tabular-nums" testID="session-image-elapsed">
                {formatImageElapsed(step.since, now)}
              </Text>
            </View>
            <Text variant="muted" className="leading-5">
              {line}
            </Text>
          </View>
        </View>
      </View>
    </View>
  );
}

/** The waking composer's height the last time a thread opened. */
let lastBottomHeight = 0;

/**
 * The thread as its saved copy shows it: the turns, read-only, opened at the
 * newest message like the live thread; then the status card and the composer.
 * A failure takes the composer's slot and the thread stays readable.
 */
function SavedThread({
  turns,
  projectId,
  projectSessionId,
  sessionId,
  imageStep,
  error,
  onCancel,
  onRetry,
  onRestart,
  canManageLifecycle = true,
  restarting,
  participants,
  messageAuthors,
}: {
  turns: SessionLogTurn[];
  projectId?: string;
  projectSessionId?: string;
  imageStep?: SessionImageStep | null;
  participants?: SessionParticipants;
  messageAuthors?: SessionMessageAuthors;
  sessionId?: string;
  error?: SessionConnectError | null;
  onCancel: () => void;
  /** The connection was lost, not the session: open it again without a restart. */
  onRetry?: () => void;
  onRestart?: () => void;
  canManageLifecycle?: boolean;
  restarting?: boolean;
}) {
  const insets = useSafeAreaInsets();
  const asksEnabled = Boolean(projectId && projectSessionId);
  const parkedAsks = useSessionNeedsYou(projectId ?? '', projectSessionId ?? '', {
    enabled: asksEnabled,
  }).asks;
  const { mutateAsync: answerParkedAsk } = useAnswerSessionAsk(projectId ?? '');
  const parkedAskIdByRequest = React.useMemo(() => parkedAskIdMap(parkedAsks), [parkedAsks]);
  const parkedPermissions = React.useMemo(
    () => mergePendingPermissions([], parkedAsks, sessionId ?? projectSessionId ?? ''),
    [parkedAsks, sessionId, projectSessionId],
  );
  const accessAsks = React.useMemo(() => accessAsksFrom(parkedAsks), [parkedAsks]);
  const handleParkedPermissionReply = React.useCallback(
    async (requestId: string, reply: PermissionReply) => {
      const askId = parkedAskIdByRequest.get(requestId);
      if (!askId) throw new Error('Permission request is no longer pending.');
      await answerParkedAsk({ askId, answer: { reply } });
    },
    [parkedAskIdByRequest, answerParkedAsk],
  );
  const handoffValue = React.useMemo(
    () => ({ projectId: projectId ?? null, requestConnect: noop }),
    [projectId],
  );
  const scrollRef = React.useRef<FlatList<SessionLogTurn>>(null);
  // Only auto-scroll on content size changes while the reader stays at the
  // bottom: dragging up to read earlier messages must never snap back down.
  // A thread the reader left part way up opens there, as the live page does.
  const placeRef = React.useRef<number | null>(null);
  if (placeRef.current === null) placeRef.current = sessionId ? openFromEnd(sessionId, turns) : 0;
  const followRef = React.useRef(true);
  // Holds the turn on screen in place while older ones join, as the live page does.
  const [holdPosition, setHoldPosition] = React.useState(false);
  const draggingRef = React.useRef(false);
  const touchingRef = React.useRef(false);
  const openFilePreview = useOpenSessionFile();
  const markdownActions = React.useMemo(() => ({ onOpenFile: openFilePreview }), [openFilePreview]);
  const viewerId = participants?.participants.find((person) => person.is_viewer)?.user_id;
  // The floating composer area's height: the newest turn rests above it.
  // It starts at the last one's, so the first paint already ends above it.
  const [bottomHeight, setBottomHeight] = React.useState(lastBottomHeight);
  const handleBottomHeight = React.useCallback((height: number) => {
    lastBottomHeight = height;
    setBottomHeight(height);
  }, []);
  const handleScrollBeginDrag = React.useCallback(() => {
    draggingRef.current = true;
    followRef.current = false;
    placeRef.current = 0;
    setHoldPosition(true);
  }, []);
  const handleScrollSettle = React.useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (draggingRef.current) return;
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const distanceFromBottom = contentSize.height - (contentOffset.y + layoutMeasurement.height);
    if (distanceFromBottom <= AT_END_PX) {
      followRef.current = true;
      setHoldPosition(false);
    }
  }, []);
  const handleScrollEndDrag = React.useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      draggingRef.current = false;
      const offset = Math.max(0, event.nativeEvent.contentOffset.y || 0);
      const target = event.nativeEvent.targetContentOffset;
      if (
        waitForMomentumEnd({
          platform: Platform.OS,
          offset,
          velocityY: event.nativeEvent.velocity?.y ?? 0,
          targetOffsetY: target ? Math.max(0, target.y || 0) : undefined,
        })
      ) {
        return;
      }
      handleScrollSettle(event);
    },
    [handleScrollSettle],
  );
  const handleScroll = React.useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    sizeRef.current.offset = Math.max(0, event.nativeEvent.contentOffset.y || 0);
    revealRef.current();
  }, []);
  const handleLayout = React.useCallback((event: LayoutChangeEvent) => {
    sizeRef.current.viewport = event.nativeEvent.layout.height;
    revealRef.current();
  }, []);
  const handleTouchStart = React.useCallback(() => {
    touchingRef.current = true;
  }, []);
  const handleTouchEnd = React.useCallback(() => {
    touchingRef.current = false;
  }, []);
  const revealRef = React.useRef<() => void>(noop);
  const hiddenRef = React.useRef(0);
  const sizeRef = React.useRef({ content: 0, viewport: 0, offset: 0 });
  const followToEnd = React.useCallback(() => {
    if (followRef.current && !touchingRef.current && !draggingRef.current) {
      const { content, viewport } = sizeRef.current;
      if (placeRef.current) {
        if (viewport > 0) scrollRef.current?.scrollToOffset({ offset: placeOffset(placeRef.current, content, viewport), animated: false });
        return;
      }
      // Not the list's own `scrollToEnd`: that ends at the last row and leaves
      // out the padding, so the last lines opened behind the card below.
      scrollRef.current?.getScrollResponder()?.scrollToEnd({ animated: false });
    }
  }, []);
  // Android clamps a scroll to the height it has laid out, which can trail this
  // event: a long thread then opened part way up. The next frame goes again.
  const followFrameRef = React.useRef<number | null>(null);
  const handleContentSizeChange = React.useCallback((_width: number, height: number) => {
    sizeRef.current.content = height;
    revealRef.current();
    followToEnd();
    if (followFrameRef.current !== null) cancelAnimationFrame(followFrameRef.current);
    followFrameRef.current = requestAnimationFrame(() => {
      followFrameRef.current = null;
      followToEnd();
    });
  }, [followToEnd]);
  React.useEffect(
    () => () => {
      if (followFrameRef.current !== null) cancelAnimationFrame(followFrameRef.current);
    },
    [],
  );
  const listContentContainerStyle = React.useMemo(
    () => ({ paddingTop: insets.top + FLOATING_MENU_CLEARANCE, paddingBottom: bottomHeight + LIST_END_GAP }),
    [insets.top, bottomHeight],
  );
  const sharedSession = React.useMemo(() => hasMultipleMemberAuthors(messageAuthors), [messageAuthors]);
  // The live thread's date lines, so the text does not jump down when it takes over.
  const { i18n } = useTranslation();
  const timestampLocale = resolveTurnTimestampLocale(i18n?.language) ?? undefined;
  const timestamps = React.useMemo(
    () =>
      turnTimestampMap(
        turns.flatMap((turn) =>
          turn.compaction || turn.internal
            ? []
            : [
                {
                  id: turn.id,
                  ms: recordTimeMs(turn.user.created_at) ?? recordTimeMs(turn.assistant[0]?.created_at) ?? null,
                },
              ],
        ),
        { locale: timestampLocale },
      ),
    [turns, timestampLocale],
  );
  const renderTurn = React.useCallback(
    ({ item: turn, index }: { item: SessionLogTurn; index: number }) => {
      const gap = turnTopGap({ index: index + hiddenRef.current, working: false, pending: false, previousPending: false });
      return (
        <View style={gap > 0 ? { marginTop: gap } : undefined}>
          <SessionTurn
            turn={turn}
            sessionId={sessionId}
            timestampLabel={timestamps.get(turn.id)?.display}
            timestampA11yLabel={timestamps.get(turn.id)?.accessibilityLabel}
            onFileMention={openFilePreview}
            rewindDisabled
            sender={sharedSession ? messageAvatarPerson(messageAuthors, turn.id) : null}
            stoppedBy={turnStoppedBy(messageAuthors, viewerId, turn.id)}
          />
        </View>
      );
    },
    [messageAuthors, sharedSession, sessionId, viewerId, openFilePreview, timestamps],
  );
  // A paused session is still a conversation to read back: its older pages
  // come from the server, no computer needed. As in `SessionPage`, the list
  // holds the turn on screen in place only while a page lands above it.
  const { hasOlder, olderFailed, isLoadingOlder, loadOlder } = useSessionLogOlder(
    { projectId: projectId ?? '', sessionId: projectSessionId ?? '' },
    sessionId,
    { enabled: asksEnabled },
  );
  // The newest turns first, older ones as the reader nears the top (as the live page).
  const { listTurns, hiddenCount, reveal, keyOf } = useTailTurns({
    turns,
    sessionId: sessionId ?? '',
    geometry: () => {
      const { content, viewport, offset } = sizeRef.current;
      return { viewportHeight: content > 0 ? viewport : 0, above: followRef.current ? content - viewport - (placeRef.current ?? 0) : offset };
    },
    onReveal: () => setHoldPosition(!(placeRef.current && sizeRef.current.offset <= 0)),
    onRevealed: () => {
      if (followRef.current) setHoldPosition(false);
    },
  });
  revealRef.current = reveal;
  hiddenRef.current = hiddenCount;
  const handleLoadOlder = React.useCallback(() => {
    haptics.tap();
    followRef.current = false;
    placeRef.current = 0;
    setHoldPosition(true);
    void loadOlder();
  }, [loadOlder]);
  const hasTurns = turns.length > 0;
  // Always a view, as in the live page: the hold counts the list's children.
  const olderHeader = React.useMemo(
    () => (
      <View collapsable={false}>
        {hiddenCount === 0 && (hasOlder || olderFailed) ? (
          <OlderMessagesButton hasOlder={hasOlder} olderFailed={olderFailed} isLoadingOlder={isLoadingOlder} turnCount={hasTurns ? 1 : 0} onPress={handleLoadOlder} />
        ) : null}
      </View>
    ),
    [hiddenCount, hasOlder, olderFailed, isLoadingOlder, hasTurns, handleLoadOlder],
  );
  // Laid out exactly as `SessionPage`'s list: no list-level side padding (each
  // turn pads itself, `px-4` in `SessionTurn`), web's `mt-12` between turns
  // (`turnTopGap`), and attachment tiles / file mentions opening the Recent
  // files sheet (`ToolFilePreviewHost`).
  return (
    <ConnectorHandoffContext.Provider value={handoffValue}>
      <View style={{ flex: 1 }} className="bg-background">
        <FlatList
          ref={scrollRef}
          data={listTurns}
          contentOffset={OPENS_AT_END}
          keyExtractor={keyOf}
          renderItem={renderTurn}
          ListHeaderComponent={olderHeader}
          maintainVisibleContentPosition={holdPosition ? MAINTAIN_FIRST_VISIBLE : undefined}
          style={{ flex: 1 }}
          contentContainerStyle={listContentContainerStyle}
          windowSize={5}
          maxToRenderPerBatch={5}
          initialNumToRender={4}
          updateCellsBatchingPeriod={50}
          overScrollMode="never"
          scrollsChildToFocus={false}
          scrollEventThrottle={16}
          onScroll={handleScroll}
          onLayout={handleLayout}
          onScrollBeginDrag={handleScrollBeginDrag}
          onScrollEndDrag={handleScrollEndDrag}
          onMomentumScrollEnd={handleScrollSettle}
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchEnd}
          onContentSizeChange={handleContentSizeChange}
        />

        <FloatingComposerArea onHeight={handleBottomHeight}>
          <PermissionPromptCard
            containerClassName="px-4 pb-2"
            permissions={parkedPermissions}
            sessionControls={false}
            onReply={handleParkedPermissionReply}
          />
          {projectId ? (
            <SessionAccessPrompt
              containerClassName="px-4 pb-2"
              projectId={projectId}
              asks={accessAsks}
            />
          ) : null}
          {error ? (
            <View className="px-4 pb-3 pt-1">
              <SessionIssueCard
                issue={error.issue}
                layout="card"
                onRetry={onRetry}
                onRestart={onRestart}
                onBack={onCancel}
                busy={restarting}
                canManage={canManageLifecycle}
                sessionId={sessionId}
              />
            </View>
          ) : (
            <>
              {imageStep ? <ImageStatus step={imageStep} /> : null}
              <View className="px-4 pb-3 pt-1">
                <WakingComposer />
              </View>
            </>
          )}
        </FloatingComposerArea>

        <ToolFilePreviewHost />
        {sessionId ? (
          <ActivitySheetHost
            sessionId={sessionId}
            markdownActions={markdownActions}
            connectorHandoff={handoffValue}
          />
        ) : null}
      </View>
    </ConnectorHandoffContext.Provider>
  );
}

