/**
 * AgentChatPage — the caller's chat with an Agent (`kortix_bot`), shown in
 * the project's view route as the tab-store page `page:agent:<botId>`.
 *
 * Opening the chat creates no session. The chat is its stored messages
 * (`useBotMessages`); a person writes with `useSendBotMessage`. A top-level
 * message starts a thread; the server gives each thread its own worker
 * session, and the Agent answers in that thread. Replies show under their
 * root, a long thread folds to its newest three, and each thread ends with
 * its reply count as the Reply control: a tap makes the next send a reply
 * in that thread (`thread_root_id`).
 *
 *   header    The floating hamburger and the Agent's mark and name.
 *   list      Inverted: the newest at the bottom, older pages load at the top.
 *             Person messages are the thread's bubble on the right; the
 *             Agent's are plain markdown on the left; a notice is a centred
 *             muted line. A thread worker's open question or permission is a
 *             card at the end of its thread (`QuestionPrompt`,
 *             `PermissionPromptCard`), answered through the asks API.
 *   input bar While a thread waits on the person, a bar above the composer
 *             says "A thread needs your input · <thread>". Answer scrolls to
 *             the card and picks the thread. The bar does not name the
 *             thread the composer replies to now.
 *   composer  The app's `Composer`, "Replying to …" in its header while a
 *             thread is picked. The text clears on send; a refused send puts
 *             it back and shows a toast.
 *   live      While a thread works (a running worker, or a person's message
 *             with no reply yet), the messages, the chat and the asks re-read
 *             every 5 s. The asks also re-read on focus and every 30 s.
 *
 * An older server answers the chat without `workers`: its `session_id` is the
 * chat session, and `onOpenSession` opens it as an ordinary thread. A chat
 * from before threads keeps that session (`session_id` no worker holds, then
 * `previous_session_ids`): an "Earlier conversation" row at the top of the
 * list opens the newest one the same way. Each thread's footer has "View
 * work", which opens the thread's worker session through `onOpenSession`.
 */

import * as React from 'react';
import { FlatList, Keyboard, Platform, Pressable, View, type ListRenderItem, type TextInputInstance } from 'react-native';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import Reanimated, { useAnimatedStyle } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColorScheme } from 'nativewind';
import { useIsFocused } from 'expo-router/react-navigation';
import { useTranslation } from 'react-i18next';
import { stripReferenceBlocks } from '@kortix/shared';
import type { Bot, BotMessageArtifact, SessionAskAnswer } from '@kortix/sdk';
import {
  useAnswerSessionAsk,
  useBotChat,
  useBotMessages,
  useBotRuns,
  useSendBotMessage,
  useSessionAsks,
  type BotMessageDraft,
} from '@kortix/sdk/react';
import { safeHttpUrl } from '@kortix/shared';

import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { FilePreview } from '@/components/files/FilePreviewRenderers';
import { Composer } from '@/components/kortix/composer';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { CopyContentButton, KortixBottomSheetModal } from '@/components/kortix/sheet';
import { TextShimmer } from '@/components/kortix/text-shimmer';
import { useToast } from '@/components/kortix/toast-provider';
import { BotThreadMark, useMarkBotReadWhileVisible } from '@/components/bots/bot-chat';
import { FLOATING_MENU_CLEARANCE, FloatingMenuButton } from '@/components/session/FloatingMenuButton';
import { ConnectorHandoffProvider, ConnectorHandoffSession } from '@/components/session/ConnectorHandoffProvider';
import { SessionThreadTitle } from '@/components/session/SessionThreadTitle';
import { QuestionPrompt } from '@/components/session/QuestionPrompt';
import { PermissionPromptCard } from '@/components/session/PermissionPromptCard';
import type { PermissionReply } from '@/components/session/tool/tool-part-renderer';
import { MarkdownText } from '@/components/markdown/markdown-text';
import { TextPartBlock } from '@/components/session/turn/text-part';
import { UserMessageBubble } from '@/components/session/turn/user-message';
import { AgentPixelMark } from '@/components/session/tool/shared/agent-pixel-mark';
import { openArtifactLink } from '@/lib/artifacts/open-artifact-link';
import {
  agentChatRows,
  agentChatThreads,
  askAsPermission,
  askAsQuestion,
  botMessageDraft,
  chatHasThreads,
  earlierChatSessionIds,
  noticePlainText,
  sendErrorKey,
  startingThreadIds,
  threadAsks,
  threadExcerpt,
  threadNeedingInput,
  threadWorkSessions,
  workingThreadIds,
  type AgentChatRow,
  type ThreadNeedingInput,
} from '@/lib/bots/agent-chat';
import { botMarkSlug } from '@/lib/bots/bot-rows';
import { getFilePreviewType } from '@/lib/files/preview-type';
import { haptics } from '@/lib/haptics';
import { ArrowBendUpLeftIcon, CaretRightIcon, ClockCounterClockwiseIcon, FileTextIcon, XIcon } from '@/lib/icons';
import { useProjectBranches, useProjectFileContent } from '@/lib/projects/hooks';
import type { QuestionAnswer } from '@/lib/session/types';
import { openLink } from '@/lib/utils/open-link';
import mobileType from '@/lib/ui/type-scale.json';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';
import { useArtifactViewerStore } from '@/stores/artifact-viewer-store';

/** The thread composer's resting gap and its gap to the keyboard (ProjectHome's values). */
const COMPOSER_BOTTOM_GAP = 12;
const KEYBOARD_GAP = 12;
/** Re-read interval while a thread works (the SDK's live DM interval). */
const LIVE_MS = 5_000;
/** How often "Working…" re-checks a send that has no reply yet. */
const AWAIT_TICK_MS = 15_000;
/** Mention chips have no sessions to name here. */
const PERSON_MESSAGE_TEXT_STYLE = { fontFamily: 'Roobert-Regular', ...mobileType.conversation } as const;
/** File preview sheet partial detent so iOS 26 sheet glass activates (`withFullDetent` adds full screen). */
const FILE_SHEET_SNAP_POINTS = ['88%'];

interface ReplyTarget {
  rootId: string;
  excerpt: string;
}

interface MessagePreviewFile {
  path: string;
  name: string;
  sessionId: string | null;
}

function repoRelativePath(path: string): string {
  return path.replace(/^\/workspace\//, '').replace(/^\/+/, '');
}

export function AgentChatPage({
  projectId,
  bot,
  botMissing = false,
  onOpenDrawer,
  onOpenSession,
}: {
  projectId: string;
  /** Null while the Agent list loads, and when the list holds no such Agent. */
  bot: Bot | null;
  /** The Agent list loaded without this Agent (removed, or no access): the not-found state. */
  botMissing?: boolean;
  onOpenDrawer: () => void;
  /** A session of the chat (an older server's chat, an earlier conversation, a thread's work): open it as an ordinary thread. */
  onOpenSession: (bot: Bot, sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const insets = useSafeAreaInsets();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const isFocused = useIsFocused();
  const botId = bot?.bot_id ?? null;

  // Gets or creates the chat (a POST): no session starts. Each mount asks again.
  const chat = useBotChat(projectId, botId);
  const chatData = chat.data;
  const threaded = !!chatData && chatHasThreads(chatData);

  // An older server: the chat is a session. Open it once this mount's read confirmed it,
  // or immediately from cache when offline (`paused`) so it never spins forever.
  const legacyConfirmed = chat.isFetchedAfterMount || chat.fetchStatus === 'paused';
  const legacySessionId = chatData && !threaded && legacyConfirmed ? chatData.session_id : '';
  const openedLegacyRef = React.useRef(false);
  React.useEffect(() => {
    if (!bot || !legacySessionId || openedLegacyRef.current) return;
    openedLegacyRef.current = true;
    onOpenSession(bot, legacySessionId);
  }, [bot, legacySessionId, onOpenSession]);

  // "Working…" for a send with no reply yet expires on a timer, not only on new data.
  const [now, setNow] = React.useState(() => Date.now());
  const [working, setWorking] = React.useState(false);
  const runsQuery = useBotRuns(projectId, botId, { enabled: threaded, live: working && isFocused, poll: isFocused });
  const workerSessionIds = React.useMemo(() => {
    const ids = new Set<string>();
    for (const worker of chatData?.workers ?? []) {
      if (worker.status === 'running' && worker.session_id) ids.add(worker.session_id);
    }
    for (const run of runsQuery.data ?? []) {
      if (run.status === 'running' && run.session_id) ids.add(run.session_id);
    }
    return [...ids];
  }, [chatData?.workers, runsQuery.data]);
  const dm = useBotMessages(projectId, botId, {
    enabled: threaded,
    sessionIds: workerSessionIds,
    live: working && isFocused,
  });
  const threads = React.useMemo(() => agentChatThreads(dm.messages), [dm.messages]);
  const workingIds = React.useMemo(
    () => workingThreadIds(chatData, threads, now, runsQuery.data),
    [chatData, threads, now, runsQuery.data]
  );
  const anyWorking = workingIds.size > 0;
  React.useEffect(() => setWorking(anyWorking), [anyWorking]);

  // The project's open asks (one query per project, shared with the session pages).
  const asksQuery = useSessionAsks(projectId, { enabled: threaded, poll: isFocused });
  const refetchAsks = asksQuery.refetch;
  // Coming back to the chat reads the asks again.
  React.useEffect(() => {
    if (isFocused && threaded) void refetchAsks();
  }, [isFocused, threaded, refetchAsks]);

  // While a thread works, the chat (its workers) and the asks re-read with the messages, and the clock ticks.
  const refetchChat = chat.refetch;
  React.useEffect(() => {
    if (!anyWorking || !isFocused) return;
    const live = setInterval(() => {
      void refetchChat();
      void refetchAsks();
    }, LIVE_MS);
    const tick = setInterval(() => setNow(Date.now()), AWAIT_TICK_MS);
    return () => {
      clearInterval(live);
      clearInterval(tick);
    };
  }, [anyWorking, isFocused, refetchChat, refetchAsks]);
  // A new message moves the clock, so a reply ends "Working…" at once.
  const lastSeq = dm.messages.at(-1)?.seq ?? 0;
  React.useEffect(() => setNow(Date.now()), [lastSeq]);

  useMarkBotReadWhileVisible(projectId, bot, isFocused && threaded);

  const [expanded, setExpanded] = React.useState<ReadonlySet<string>>(() => new Set());
  const workSessions = React.useMemo(() => threadWorkSessions(chatData, threads), [chatData, threads]);
  const asksByRoot = React.useMemo(() => threadAsks(asksQuery.data?.asks, workSessions), [asksQuery.data, workSessions]);
  const rows = React.useMemo(
    () => agentChatRows(threads, expanded, workingIds, workSessions, asksByRoot, startingThreadIds(chatData, workingIds)),
    [threads, expanded, workingIds, workSessions, asksByRoot, chatData]
  );
  // The chat's session from before threads (newest first): the list's top row opens the newest.
  const earlierSessionId = (threaded && chatData ? earlierChatSessionIds(chatData) : [])[0] ?? null;
  // Inverted list: the newest row first.
  const listRows = React.useMemo(() => [...rows].reverse(), [rows]);

  const [replyTo, setReplyTo] = React.useState<ReplyTarget | null>(null);
  const [previewFile, setPreviewFile] = React.useState<MessagePreviewFile | null>(null);
  const [previewCopyText, setPreviewCopyText] = React.useState('');
  const fileSheetRef = React.useRef<BottomSheetModal>(null);
  const listRef = React.useRef<FlatList<AgentChatRow>>(null);
  const inputRef = React.useRef<TextInputInstance>(null);
  const send = useSendBotMessage(projectId, botId ?? '');
  const { mutateAsync: sendMessage } = send;
  const cancelReply = React.useCallback(() => setReplyTo(null), []);

  const pickThread = React.useCallback(
    (rootId: string) => {
      haptics.selection();
      const root = threads.find((thread) => thread.rootId === rootId)?.root;
      setReplyTo({ rootId, excerpt: threadExcerpt(root?.text ?? '') });
      // Reply means type now: the keyboard opens on the composer.
      inputRef.current?.focus();
    },
    [threads]
  );
  const openSession = React.useCallback(
    (sessionId: string) => {
      if (!bot) return;
      haptics.tap();
      onOpenSession(bot, sessionId);
    },
    [bot, onOpenSession]
  );
  const expandThread = React.useCallback((rootId: string) => {
    haptics.selection();
    setExpanded((prev) => new Set(prev).add(rootId));
  }, []);

  // The asks API id of a card's request. A ref keeps the answer callbacks stable, so `ChatRow`'s memo holds.
  const askIdByRequest = React.useRef(new Map<string, string>());
  askIdByRequest.current = new Map([...asksByRoot.values()].flat().map((ask) => [ask.request_id, ask.id]));
  const { mutateAsync: answerAsk } = useAnswerSessionAsk(projectId);
  const decide = React.useCallback(
    async (requestId: string, answer: SessionAskAnswer) => {
      const askId = askIdByRequest.current.get(requestId);
      try {
        if (!askId) throw new Error('The ask is no longer open');
        await answerAsk({ askId, answer });
      } catch (error) {
        toast.error(t('bots.chat.answerFailed'));
        throw error;
      }
      // The worker goes on: read its state, and show "Working…" at once.
      void refetchChat();
      setNow(Date.now());
    },
    [answerAsk, refetchChat, toast, t]
  );
  const answerQuestion = React.useCallback(
    (requestId: string, answers: QuestionAnswer[]) => decide(requestId, { answers }),
    [decide]
  );
  const dismissQuestion = React.useCallback((requestId: string) => decide(requestId, { dismiss: true }), [decide]);
  // The permission card re-enables itself on a failure but does not catch it: the toast is the error.
  const answerPermission = React.useCallback(
    (requestId: string, reply: PermissionReply) => decide(requestId, { reply }).catch(() => undefined),
    [decide]
  );

  // The status bar above the composer. Answer shows the thread's card, then picks the thread.
  const needing = threadNeedingInput(asksByRoot, threads, replyTo?.rootId);
  const answerInThread = React.useCallback(
    (rootId: string) => {
      const index = listRows.findIndex((row) => row.key === `ask:${rootId}`);
      if (index >= 0) listRef.current?.scrollToIndex({ index, viewPosition: 0.5, animated: true });
      // pickThread plays the selection haptic and focuses the composer.
      pickThread(rootId);
    },
    [listRows, pickThread]
  );
  // A row not measured yet: jump near it, then scroll to it once it rendered.
  const scrollRetryRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(
    () => () => {
      if (scrollRetryRef.current !== null) {
        clearTimeout(scrollRetryRef.current);
        scrollRetryRef.current = null;
      }
    },
    []
  );
  const onScrollToIndexFailed = React.useCallback((info: { index: number; averageItemLength: number }) => {
    listRef.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false });
    if (scrollRetryRef.current !== null) clearTimeout(scrollRetryRef.current);
    scrollRetryRef.current = setTimeout(() => {
      scrollRetryRef.current = null;
      listRef.current?.scrollToIndex({ index: info.index, viewPosition: 0.5, animated: true });
    }, 100);
  }, []);

  const handleSend = React.useCallback(
    async (text: string, target: ReplyTarget | null): Promise<boolean> => {
      if (!text || !threaded || !bot) return false;
      // Plain messages set `continue_thread: true` so they continue the chat's
      // last thread instead of spawning a fresh worker per message.
      const draft: BotMessageDraft = botMessageDraft(text, target?.rootId);
      haptics.tap();
      setReplyTo(null);
      setNow(Date.now());
      // A plain message lands at the bottom: show it. A reply shows in its thread.
      if (!target) listRef.current?.scrollToOffset({ offset: 0, animated: true });
      try {
        await sendMessage(draft);
        return true;
      } catch (error: unknown) {
        toast.error(t(sendErrorKey(error), { name: bot.name }));
        if (target) setReplyTo((current) => current ?? target);
        return false;
      }
    },
    [threaded, bot, sendMessage, toast, t]
  );

  const openMessageFile = React.useCallback(
    (path: string, ownerSessionId: string | null) => {
      if (!path) return;
      haptics.tap();
      if (openArtifactLink(path)) return;
      const safe = safeHttpUrl(path);
      if (safe) {
        void openLink(safe);
        return;
      }
      setPreviewCopyText('');
      setPreviewFile({
        path,
        name: path.split('/').pop() || path,
        sessionId: ownerSessionId,
      });
      fileSheetRef.current?.present();
    },
    []
  );

  const openMessageArtifact = React.useCallback(
    (artifact: BotMessageArtifact) => {
      haptics.tap();
      if (artifact.url && openArtifactLink(artifact.url)) return;
      useArtifactViewerStore.getState().open({ projectId, artifactId: artifact.artifact_id });
    },
    [projectId]
  );

  const openPreviewSession = React.useCallback(
    (sessionId: string) => {
      fileSheetRef.current?.dismiss();
      openSession(sessionId);
    },
    [openSession]
  );

  // The composer rests on the safe-area line and rides the keyboard via
  // GPU-composited translateY with zero per-frame Yoga relayout.
  const restingGap = Math.max(insets.bottom, COMPOSER_BOTTOM_GAP);
  const { height: keyboardHeight, progress } = useReanimatedKeyboardAnimation();
  const keyboardShiftStyle = useAnimatedStyle(() => ({
    transform: [
      { translateY: Math.min(0, (keyboardHeight?.value ?? 0) + progress.value * (restingGap - KEYBOARD_GAP)) },
    ],
  }));
  const centerShiftStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: (keyboardHeight?.value ?? 0) / 2 }],
  }));

  const workSessionsRef = React.useRef(workSessions);
  workSessionsRef.current = workSessions;
  const openThreadFile = React.useCallback(
    (path: string, messageSessionId: string | null, threadId: string) => {
      openMessageFile(path, messageSessionId ?? workSessionsRef.current.get(threadId) ?? null);
    },
    [openMessageFile]
  );

  const renderItem = React.useCallback<ListRenderItem<AgentChatRow>>(
    ({ item }) => (
      <ChatRow
        row={item}
        isDark={isDark}
        onReply={pickThread}
        onExpand={expandThread}
        onOpenSession={openSession}
        onOpenFile={openThreadFile}
        onOpenArtifact={openMessageArtifact}
        onAnswerQuestion={answerQuestion}
        onDismissQuestion={dismissQuestion}
        onAnswerPermission={answerPermission}
      />
    ),
    [
      isDark,
      pickThread,
      expandThread,
      openSession,
      openThreadFile,
      openMessageArtifact,
      answerQuestion,
      dismissQuestion,
      answerPermission,
    ]
  );
  const earlierRow = earlierSessionId ? (
    <EarlierConversationRow onPress={() => openSession(earlierSessionId)} />
  ) : null;

  const failed =
    (chat.isError && !chatData) ||
    (Boolean(chatData) && !threaded && legacyConfirmed && !legacySessionId) ||
    (dm.isError && dm.messages.length === 0);
  const loading = !bot || !chatData || !threaded || dm.isLoading || Boolean(dm.isPending);
  const { loadOlder, hasOlder, isLoadingOlder } = dm;
  const retry = React.useCallback(() => {
    haptics.tap();
    void refetchChat();
    void dm.refetch();
  }, [refetchChat, dm]);

  const title = bot ? (
    <SessionThreadTitle title={bot.name} leading={<BotThreadMark bot={bot} />} />
  ) : undefined;
  const pageBackground = THEME[isDark ? 'dark' : 'light'].background;

  const page = (
    <View className="flex-1 bg-background">
      <View className="flex-1">
        {botMissing && !bot ? (
          <Reanimated.View className="flex-1 items-center justify-center gap-2 px-8" style={centerShiftStyle}>
            <Text variant="small" className="text-center leading-5">
              {t('bots.chat.notFoundTitle')}
            </Text>
            <Text variant="muted" className="text-center">
              {t('bots.chat.notFoundDescription')}
            </Text>
          </Reanimated.View>
        ) : failed ? (
          <Reanimated.View className="flex-1 items-center justify-center gap-2 px-4" style={centerShiftStyle}>
            <Text variant="small" className="leading-5">
              {t('bots.chat.loadFailed')}
            </Text>
            <Button variant="secondary" size="sm" className="rounded-full" onPress={retry}>
              <Text>{t('bots.chat.tryAgain')}</Text>
            </Button>
          </Reanimated.View>
        ) : loading ? (
          <Reanimated.View className="flex-1 items-center justify-center" style={centerShiftStyle}>
            <KortixLoader />
          </Reanimated.View>
        ) : rows.length === 0 ? (
          <View className="flex-1" style={{ paddingTop: insets.top + FLOATING_MENU_CLEARANCE }}>
            {earlierRow}
            <Reanimated.View
              className="flex-1 items-center justify-center gap-3 px-8"
              style={centerShiftStyle}
              onTouchStart={Keyboard.dismiss}>
              <AgentPixelMark slug={botMarkSlug(bot)} size={21} tile={32} />
              <Text className="text-center text-muted-foreground">{t('bots.chat.empty', { name: bot.name })}</Text>
            </Reanimated.View>
          </View>
        ) : (
          <Reanimated.View className="flex-1" style={keyboardShiftStyle}>
            <FlatList
              ref={listRef}
              inverted
              data={listRows}
              keyExtractor={rowKey}
              renderItem={renderItem}
              keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
              keyboardShouldPersistTaps="handled"
              scrollsChildToFocus={false}
              overScrollMode="never"
              windowSize={5}
              maxToRenderPerBatch={5}
              initialNumToRender={8}
              updateCellsBatchingPeriod={50}
              // Inverted: the top padding is the bottom of the screen, the bottom padding its top.
              contentContainerStyle={{ paddingTop: 16, paddingBottom: insets.top + FLOATING_MENU_CLEARANCE }}
              onEndReached={hasOlder ? () => void loadOlder() : undefined}
              onEndReachedThreshold={0.5}
              onScrollToIndexFailed={onScrollToIndexFailed}
              // Inverted: the footer is the top of the list. Older pages load there; the
              // earlier conversation shows once nothing older is left.
              ListFooterComponent={
                isLoadingOlder ? (
                  <View className="items-center py-3">
                    <KortixLoader customSize={16} />
                  </View>
                ) : hasOlder ? undefined : (
                  earlierRow ?? undefined
                )
              }
            />
          </Reanimated.View>
        )}

        <Reanimated.View className="px-4" style={[{ paddingBottom: restingGap }, keyboardShiftStyle]}>
          <BotComposer
            projectId={projectId}
            placeholder={bot ? t('bots.chat.placeholder', { name: bot.name }) : undefined}
            disabled={!threaded}
            inputRef={inputRef}
            replyTo={replyTo}
            onCancelReply={cancelReply}
            needing={rows.length > 0 ? needing : null}
            onAnswerNeeding={answerInThread}
            onSend={handleSend}
          />
        </Reanimated.View>
      </View>

      <FloatingMenuButton onPress={onOpenDrawer} fade title={title} />

      <KortixBottomSheetModal
        ref={fileSheetRef}
        title={previewFile?.name}
        titleTrailing={previewCopyText ? <CopyContentButton text={previewCopyText} /> : undefined}
        snapPoints={FILE_SHEET_SNAP_POINTS}
        enableDynamicSizing={false}
        topInset={insets.top}
        enablePanDownToClose
        enableContentPanningGesture={false}
        backgroundStyle={{ backgroundColor: pageBackground }}
        onDismiss={() => {
          setPreviewCopyText('');
          setPreviewFile(null);
        }}>
        {previewFile ? (
          <BotFilePreviewBody
            projectId={projectId}
            file={previewFile}
            onCopyTextChange={setPreviewCopyText}
            onOpenSession={openPreviewSession}
          />
        ) : null}
      </KortixBottomSheetModal>
    </View>
  );
  // A connect card in a reply opens its sign-in sheet over this chat.
  return <ConnectorHandoffProvider projectId={projectId}>{page}</ConnectorHandoffProvider>;
}

/**
 * Isolated composer child so typing a character only re-renders the composer
 * card and never re-renders `AgentChatPage` or its `FlatList`.
 */
const BotComposer = React.memo(function BotComposer({
  projectId,
  placeholder,
  disabled,
  inputRef,
  replyTo,
  onCancelReply,
  needing,
  onAnswerNeeding,
  onSend,
}: {
  projectId: string;
  placeholder?: string;
  disabled: boolean;
  inputRef: React.RefObject<TextInputInstance | null>;
  replyTo: ReplyTarget | null;
  onCancelReply: () => void;
  needing: ThreadNeedingInput | null;
  onAnswerNeeding: (rootId: string) => void;
  onSend: (text: string, target: ReplyTarget | null) => Promise<boolean>;
}) {
  const [value, setValue] = React.useState('');
  const valueRef = React.useRef(value);
  valueRef.current = value;
  const replyToRef = React.useRef(replyTo);
  replyToRef.current = replyTo;
  const submittingRef = React.useRef(false);

  const handleChangeText = React.useCallback((next: string) => {
    valueRef.current = next;
    setValue(next);
  }, []);

  const handleSubmit = React.useCallback(async () => {
    if (submittingRef.current || disabled) return;
    const text = valueRef.current.trim();
    if (!text) return;
    submittingRef.current = true;
    const target = replyToRef.current;
    valueRef.current = '';
    setValue('');
    try {
      const ok = await onSend(text, target);
      if (!ok) {
        setValue((current) => {
          const next = current || text;
          valueRef.current = next;
          return next;
        });
      }
    } finally {
      submittingRef.current = false;
    }
  }, [disabled, onSend]);

  const header = React.useMemo(
    () => (replyTo ? <ReplyChip target={replyTo} onCancel={onCancelReply} /> : undefined),
    [replyTo, onCancelReply]
  );

  return (
    <>
      {needing ? <ThreadInputBar thread={needing} onAnswer={onAnswerNeeding} /> : null}
      <Composer
        projectId={projectId}
        value={value}
        onChangeText={handleChangeText}
        onSubmit={handleSubmit}
        placeholder={placeholder}
        disabled={disabled}
        inputRef={inputRef}
        header={header}
      />
    </>
  );
});

/** Preview body for a file tapped inside a Bot message. */
function BotFilePreviewBody({
  projectId,
  file,
  onCopyTextChange,
  onOpenSession,
}: {
  projectId: string;
  file: MessagePreviewFile;
  onCopyTextChange: (text: string) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const branches = useProjectBranches(projectId);
  const refName = branches.data?.default_branch ?? '';
  const relPath = repoRelativePath(file.path);
  const content = useProjectFileContent(projectId, relPath, refName);
  const copyText = !content.isError && typeof content.data?.content === 'string' ? content.data.content : '';
  React.useEffect(() => {
    onCopyTextChange(copyText);
  }, [copyText, onCopyTextChange]);

  if (branches.isPending || (refName && content.isPending)) {
    return (
      <View className="flex-1 items-center justify-center">
        <KortixLoader size="small" />
      </View>
    );
  }
  if (!refName || content.isError || !content.data) {
    return (
      <View className="flex-1 items-center justify-center gap-3 px-8">
        <Text variant="muted" className="text-center">
          {file.path}
        </Text>
        {file.sessionId ? (
          <Button
            variant="secondary"
            size="sm"
            className="rounded-full"
            onPress={() => onOpenSession(file.sessionId!)}>
            <Text>{t('bots.chat.viewWork')}</Text>
          </Button>
        ) : null}
      </View>
    );
  }
  return (
    <FilePreview
      content={content.data.content}
      fileName={file.name}
      previewType={getFilePreviewType(file.name)}
      filePath={relPath}
    />
  );
}

const rowKey = (row: AgentChatRow) => row.key;

/** The composer's header while a thread is picked: what the send replies to, and an X. */
function ReplyChip({ target, onCancel }: { target: ReplyTarget; onCancel: () => void }) {
  const { t } = useTranslation();
  return (
    <View className="flex-row items-center gap-2">
      <Icon as={ArrowBendUpLeftIcon} size={16} className="text-muted-foreground" />
      <Text variant="muted" numberOfLines={1} className="flex-1 leading-5">
        {target.excerpt ? t('bots.chat.replyingTo', { excerpt: target.excerpt }) : t('bots.chat.replyingInThread')}
      </Text>
      <Button variant="ghost" size="icon-sm" onPress={onCancel} accessibilityLabel={t('bots.chat.cancelReply')}>
        <Icon as={XIcon} size={16} className="text-muted-foreground" />
      </Button>
    </View>
  );
}

/** Above the composer while a thread waits on the person: which thread, and Answer. */
function ThreadInputBar({ thread, onAnswer }: { thread: ThreadNeedingInput; onAnswer: (rootId: string) => void }) {
  const { t } = useTranslation();
  const orange = THEME.accent[useTone()].orange;
  return (
    <View accessibilityRole="summary" className="mb-2 flex-row items-center gap-2 rounded-xl bg-secondary px-4 py-3">
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: orange }} />
      <Text numberOfLines={1} className="flex-1 text-sm">
        <Text className="text-sm font-medium">{t('bots.chat.threadNeedsInput', { count: thread.count })}</Text>
        {thread.excerpt ? <Text className="text-sm text-muted-foreground">{` · ${thread.excerpt}`}</Text> : null}
      </Text>
      <Button variant="outline" size="sm" onPress={() => onAnswer(thread.rootId)}>
        <Text>{t('bots.chat.answerInThread')}</Text>
      </Button>
    </View>
  );
}

/** A thread worker's open ask, as the session page's card. */
function AskCard({
  row,
  onAnswerQuestion,
  onDismissQuestion,
  onAnswerPermission,
}: {
  row: Extract<AgentChatRow, { kind: 'ask' }>;
  onAnswerQuestion: (requestId: string, answers: QuestionAnswer[]) => Promise<void>;
  onDismissQuestion: (requestId: string) => Promise<void>;
  onAnswerPermission: (requestId: string, reply: PermissionReply) => Promise<void>;
}) {
  const { ask } = row;
  const question = React.useMemo(() => (ask.kind === 'question' ? askAsQuestion(ask) : null), [ask]);
  const permission = React.useMemo(() => (ask.kind === 'permission' ? askAsPermission(ask) : null), [ask]);
  const permissions = React.useMemo(() => (permission ? [permission] : []), [permission]);
  return (
    <View className="mt-3 px-4">
      {question ? (
        <QuestionPrompt key={ask.request_id} request={question} onReply={onAnswerQuestion} onReject={onDismissQuestion} />
      ) : permission ? (
        <PermissionPromptCard
          key={ask.request_id}
          permissions={permissions}
          sessionId={ask.session_id}
          sessionControls={false}
          onReply={onAnswerPermission}
        />
      ) : null}
    </View>
  );
}

/** The list's top row in a chat from before threads: opens that conversation's session. */
function EarlierConversationRow({ onPress }: { onPress: () => void }) {
  const { t } = useTranslation();
  return (
    <View className="mb-3 items-start px-1">
      <Button variant="ghost" size="sm" onPress={onPress}>
        <Icon as={ClockCounterClockwiseIcon} size={16} className="text-muted-foreground" />
        <Text className="text-muted-foreground">{t('bots.chat.earlierConversation')}</Text>
      </Button>
    </View>
  );
}

const ChatRow = React.memo(function ChatRow({
  row,
  isDark,
  onReply,
  onExpand,
  onOpenSession,
  onOpenFile,
  onOpenArtifact,
  onAnswerQuestion,
  onDismissQuestion,
  onAnswerPermission,
}: {
  row: AgentChatRow;
  isDark: boolean;
  onReply: (rootId: string) => void;
  onExpand: (rootId: string) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenFile: (path: string, messageSessionId: string | null, threadId: string) => void;
  onOpenArtifact: (artifact: BotMessageArtifact) => void;
  onAnswerQuestion: (requestId: string, answers: QuestionAnswer[]) => Promise<void>;
  onDismissQuestion: (requestId: string) => Promise<void>;
  onAnswerPermission: (requestId: string, reply: PermissionReply) => Promise<void>;
}) {
  const { t } = useTranslation();
  if (row.kind === 'ask') {
    return (
      <AskCard
        row={row}
        onAnswerQuestion={onAnswerQuestion}
        onDismissQuestion={onDismissQuestion}
        onAnswerPermission={onAnswerPermission}
      />
    );
  }
  if (row.kind === 'earlier') {
    return (
      <View className="mt-3 items-start px-1">
        <Button variant="ghost" size="sm" onPress={() => onExpand(row.threadId)}>
          <Text className="text-muted-foreground">{t('bots.chat.earlierReplies', { count: row.count })}</Text>
        </Button>
      </View>
    );
  }
  if (row.kind === 'footer') {
    const label = row.replyCount > 0 ? t('bots.chat.replies', { count: row.replyCount }) : t('bots.chat.reply');
    const workSessionId = row.workSessionId;
    return (
      <View className="mt-1 gap-1 px-1">
        {row.starting ? (
          // Nothing works yet: the same line, still.
          <Text variant="muted" numberOfLines={1} className="px-3 pt-2">
            {t('bots.chat.starting')}
          </Text>
        ) : row.working ? (
          <TextShimmer variant="muted" tone="muted" numberOfLines={1} containerStyle={{ paddingTop: 8, paddingHorizontal: 12 }}>
            {t('bots.chat.working')}
          </TextShimmer>
        ) : null}
        <View className="flex-row items-center">
          <Button
            variant="ghost"
            size="sm"
            onPress={() => onReply(row.threadId)}
            accessibilityLabel={t('bots.chat.replyLabel', { replies: label })}>
            <Icon as={ArrowBendUpLeftIcon} size={16} className="text-muted-foreground" />
            <Text className="text-muted-foreground">{label}</Text>
          </Button>
          {workSessionId ? (
            <Button variant="ghost" size="sm" onPress={() => onOpenSession(workSessionId)}>
              <Text className="text-muted-foreground">{t('bots.chat.viewWork')}</Text>
            </Button>
          ) : null}
        </View>
      </View>
    );
  }
  const { message } = row;
  // A new thread sits 24pt below the one before it; a reply 12pt below its message.
  const gap = row.first ? 'mt-6' : 'mt-3';
  if (message.source === 'notice') {
    return (
      <View className={`${gap} px-8`}>
        <Text variant="muted" className="text-center">
          {noticePlainText(message.text)}
        </Text>
      </View>
    );
  }
  const hasFiles = message.files.length > 0 || (message.artifacts?.length ?? 0) > 0;
  const files = hasFiles ? (
    <MessageFiles
      paths={message.files.map((f) => f.path)}
      artifacts={message.artifacts}
      onOpenFile={(path) => onOpenFile(path, message.session_id, row.threadId)}
      onOpenArtifact={onOpenArtifact}
    />
  ) : null;
  if (message.author === 'person') {
    // The reference blocks of `@` mentions are for the agent.
    const text = stripReferenceBlocks(message.text);
    return (
      <View className={`${gap} px-4`}>
        <View className="items-end self-end gap-1.5" style={{ maxWidth: '80%' }}>
          {text ? (
            <UserMessageBubble isDark={isDark} fullText={text}>
              <MarkdownText
                selectable
                style={[PERSON_MESSAGE_TEXT_STYLE, { color: THEME[isDark ? 'dark' : 'light'].foreground }]}
              >
                {text}
              </MarkdownText>
            </UserMessageBubble>
          ) : null}
          {files}
        </View>
      </View>
    );
  }
  return (
    <View className={`${gap} gap-1.5 px-4`}>
      {message.text ? (
        <ConnectorHandoffSession sessionId={message.session_id}>
          <TextPartBlock text={message.text} isDark={isDark} revealKey={message.message_id} />
        </ConnectorHandoffSession>
      ) : null}
      {files}
    </View>
  );
});

/** The files and artifacts a message carries: tappable rows that preview or open them. */
function MessageFiles({
  paths,
  artifacts,
  onOpenFile,
  onOpenArtifact,
}: {
  paths: string[];
  artifacts?: readonly BotMessageArtifact[];
  onOpenFile: (path: string) => void;
  onOpenArtifact: (artifact: BotMessageArtifact) => void;
}) {
  return (
    <View className="gap-1.5">
      {paths.map((path) => {
        const name = path.split('/').pop() || path;
        return (
          <Pressable
            key={path}
            onPress={() => onOpenFile(path)}
            hitSlop={4}
            accessibilityRole="button"
            accessibilityLabel={name}
            className="flex-row items-center gap-2 self-start rounded-xl bg-secondary px-3 py-2 active:opacity-70">
            <Icon as={FileTextIcon} size={16} className="text-muted-foreground" />
            <Text variant="small" numberOfLines={1} className="shrink leading-5">
              {name}
            </Text>
            <Icon as={CaretRightIcon} size={14} className="text-muted-foreground" />
          </Pressable>
        );
      })}
      {(artifacts ?? []).map((artifact) => {
        const label = artifact.url.split('/').pop() || artifact.artifact_id;
        return (
          <Pressable
            key={artifact.artifact_id}
            onPress={() => onOpenArtifact(artifact)}
            hitSlop={4}
            accessibilityRole="button"
            accessibilityLabel={label}
            className="flex-row items-center gap-2 self-start rounded-xl bg-secondary px-3 py-2 active:opacity-70">
            <Icon as={FileTextIcon} size={16} className="text-muted-foreground" />
            <Text variant="small" numberOfLines={1} className="shrink leading-5">
              {label}
            </Text>
            <Icon as={CaretRightIcon} size={14} className="text-muted-foreground" />
          </Pressable>
        );
      })}
    </View>
  );
}
