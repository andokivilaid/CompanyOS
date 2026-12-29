'use client';

import { BellIcon } from '@phosphor-icons/react';
import {
  ApiError,
  uploadDriveFile,
  type Bot,
  type BotChat,
  type BotChatWorker,
  type BotChatDrafts,
  type BotMessage,
  type BotRun,
} from '@kortix/sdk';
import {
  BOT_SUGGESTIONS_WAIT_MS,
  qk,
  classifySendError,
  projectDriveQueryOptions,
  useBotChatDrafts,
  useBotMessages,
  useBotRuns,
  useBotSuggestionsRequestedAt,
  useFeatureFlag,
  useCreateSessionReminder,
  useSendBotMessage,
  useStopBotWork,
  useSession,
  type BotMessageDraft,
  type BotMessagesView,
  type KortixSendError,
} from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { openInChatSidePanel } from '../../internal/stores/chat-side-panel-store';
import { SessionDriveFilesScope } from '../../internal/files/session-drive-files';
import { ProjectScope } from '../../internal/project-scope';
import { randomUUID } from '../../internal/lib/utils/random-uuid';
import { markSessionOnScreen } from '../../internal/lib/web-notifications';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import { errorToast, successToast } from '../../primitives/toast';
import { UiLink as Link, useUiViewerId } from '../../providers/ui-provider';
import type { AttachmentSubmission } from '../../session/composer/attachment-submission';
import { SessionChatInput, type AttachedFile, type TrackedMention } from '../../session/composer/session-chat-input';
import { appendMentionRefs } from '../../internal/lib/project-preamble';
import { markdownToPlainText } from '../spaces/space-timeline';
import { useSessionComposerPrefillStore, useSessionPrefill } from '../../session/composer/stores/session-composer-prefill-store';
import { agentComposerKey } from './agent-composer-key';
import { isRemind, readRemind } from './remind-command';
import { useAgentMentions } from './use-agent-mentions';
import { BOT_CARD_CLASS, focusBotComposer, ReplyComposer, type BotReplyTarget } from './bot-composer';
import { BotChatSkeleton } from './bot-chat-skeleton';
import { ReviewSettings } from './review-settings';
import { BotModelSwitcher } from './bot-model-switcher';
import { useLoadReveal } from '../../primitives/load-reveal';
import {
  COLUMN,
  ClosedComposer,
  DOCK_CLEARANCE,
  EarlierButton,
  ScrollButton,
  useComposerDock,
  useConversationScroll,
  useEnteringKeys,
  useMarkReadWhenSeen,
  useUnreadMarker,
} from './bot-conversation';
import { dmKey, storedIdOf } from './bot-conversation-dm';
import { BotConversationEmpty, readGreeted, type BotConversationEmptyProps } from './bot-conversation-empty';
import { conversationRows, GROUP_GAP_MS, parseReply, postWords, replyExcerpt, showSender, withReply, type ConversationItem } from './bot-conversation-items';
import { RowView, UnreadLine, type OpenWork } from './bot-conversation-rows';
import { anyThreadWaits, chatTimeline, type DecidedAsk, endedByStop, liveSessions, runningRoots, withSending } from './bot-conversation-threads';
import { askKindOf, BotAskCards, useBotAskPlan } from './bot-ask-cards';
import { BotReviewCard } from './bot-review-card';
import { type BotAskPlan, lastWroteAt, reviewOfItem, workWaitsOnAsk } from './bot-ask-plan';
import { useAskingReviews } from '../../session/prompts/review-card-store';
import type { ScrollToLatestStatus } from '../../session/thread/scroll-to-latest-button';
import { ComposerDropZone } from '../../session/composer/composer-drop-zone';
import { MessageRail } from '../../session/thread/chat-minimap';
import { ChatFind, railItems, ScrollDay, SelectionReply, useChatFind, useFileQuotes } from './chat-tools';
import { agentChatScope } from './agent-row-line';
import { plainWords } from './chat-search';
import { ChatActionsContext, type ChatActions } from './chat-actions-context';
import { UploadStatus, useSendUploads } from './send-uploads';
import { useAwayDigest } from './away-digest';
import { replySessions } from './reply-sessions';
import { BotEarlierSessions } from './bot-earlier-sessions';
import { AGENT_MOUNT, boxPathOf, ME_MOUNT, sentWhereItIs, uploadFolderOf } from './bot-file-paths';

/** How often the chat (its workers) re-reads while something works or waits (ms). */
const LIVE_CHAT_MS = 5_000;
/** How often the messages re-read while a person waits for the first word of an answer (ms), at most `PENDING_WORK_MS` long. */
const FIRST_WORD_MS = 2_500;
/** How long a thread whose worker just stopped keeps its dots while its last post is read (ms). */
const SETTLE_HOLD_MS = 6_000;
/** How long a stored send keeps its own copy (ms): a read that started before the send has answered by then. */
const SENT_HOLD_MS = 15_000;
const NO_RUNS: BotRun[] = [];

/** A person's post to the chat; its `message_id` comes with the send. */
type ThreadedDraft = Omit<BotMessageDraft, 'message_id'>;

/** A send that the server refused: drawn as "Not sent" with Retry, which sends the same draft (the same `message_id`). */
interface FailedSend {
  key: string;
  draft: ThreadedDraft & { message_id: string };
  at: string;
  error: KortixSendError | null;
  /** The refusal in words, drawn under "Not sent" with no error row (the Agent's thread limit). */
  note?: string;
}

/** The chat's sends: post, send again, and what did not send. */
interface ThreadedSend {
  post: (draft: ThreadedDraft) => void;
  resend: (item: ConversationItem) => void;
  failures: readonly FailedSend[];
  /** Sends on their way, or stored and not read back yet (`withSending`). */
  sending: readonly BotMessage[];
}

/** A send as the chat draws it until the server's own row is read. */
function sendingMessage(draft: ThreadedDraft & { message_id: string }): BotMessage {
  return {
    message_id: draft.message_id,
    chat_id: '',
    seq: 0,
    author: 'person',
    user_id: null,
    session_id: null,
    run_id: null,
    task_id: null,
    thread_root_id: draft.thread_root_id ?? null,
    text: draft.text,
    files: (draft.files ?? []).map((file) => ({ path: file.path, kind: 'file' })),
    source: 'person',
    created_at: new Date().toISOString(),
  };
}

/**
 * The person's sends of a threaded chat (`useSendBotMessage`): each one gets
 * its `message_id` here and joins the chat at once (the hook's optimistic
 * row), which reads as "working" until the Agent answers (`threadWaits`). A
 * refusal keeps a "Not sent" row with Retry, which sends the same draft
 * again. The thread limit (`429 bot_thread_limit`) says so in that row and
 * nowhere else: no toast, no error card.
 */
function useThreadedSend(projectId: string, bot: Bot, stored: readonly BotMessage[], onSent: () => unknown): ThreadedSend {
  const t = useTranslations('botPage.chat');
  const { mutateAsync } = useSendBotMessage(projectId, bot.bot_id);
  // What "Not sent" says for the thread limit.
  const limitNote = t('threadLimit', { name: bot.name });
  const [failed, setFailed] = useState<FailedSend[]>([]);
  // The hook's optimistic row lives in the read's cache: a read that started before the server stored the
  // message answers without it, and the bubble and its dots would blink out. This copy holds them.
  const [sending, setSending] = useState<BotMessage[]>([]);
  const sent = useRef(onSent);
  useEffect(() => {
    sent.current = onSent;
  }, [onSent]);
  const deliver = useCallback(
    (draft: ThreadedDraft & { message_id: string }) => {
      const others = (list: BotMessage[]) => list.filter((message) => message.message_id !== draft.message_id);
      setSending((list) => [...others(list), sendingMessage(draft)]);
      mutateAsync(draft).then((message) => {
        setSending((list) => [...others(list), message]);
        // The session it reached is on the server now: its answer is read while it is written, so not at the next poll.
        void sent.current();
        // Then the reads own it: a copy kept for good would outlive a page the chat let go of.
        setTimeout(() => setSending(others), SENT_HOLD_MS);
      }, (error: unknown) => {
        setSending(others);
        const limit = error instanceof ApiError && error.code === 'bot_thread_limit';
        const entry: FailedSend = limit
          ? { key: `unsent:${draft.message_id}`, draft, at: new Date().toISOString(), error: null, note: limitNote }
          : { key: `unsent:${draft.message_id}`, draft, at: new Date().toISOString(), error: classifySendError(error) };
        setFailed((list) => [...list.filter((f) => f.draft.message_id !== draft.message_id), entry]);
      });
    },
    [mutateAsync, limitNote],
  );
  const post = useCallback((draft: ThreadedDraft) => deliver({ ...draft, message_id: randomUUID() }), [deliver]);
  const resend = useCallback(
    (item: ConversationItem) => {
      const entry = failed.find((f) => f.key === item.key);
      if (!entry) return;
      setFailed((list) => list.filter((f) => f.key !== item.key));
      deliver(entry.draft);
    },
    [failed, deliver],
  );
  // A send whose answer was lost can still have landed: its stored row wins over "Not sent".
  const ids = useMemo(() => new Set(stored.map((message) => message.message_id)), [stored]);
  const failures = useMemo(() => failed.filter((entry) => !ids.has(entry.draft.message_id)), [failed, ids]);
  return useMemo(() => ({ post, resend, failures, sending }), [post, resend, failures, sending]);
}

/** The message a send answers, and the thread it belongs to: the send goes to the worker of that thread. */
interface ThreadReplyTarget extends BotReplyTarget {
  rootId: string;
}

/** A failed send as a person row. */
function failedItem(entry: FailedSend, viewerId: string | undefined): ConversationItem {
  return {
    kind: 'person',
    key: entry.key,
    text: entry.draft.text,
    at: entry.at,
    sender: viewerId ? { id: viewerId, name: '' } : null,
    unsent: entry.error,
    ...(entry.note ? { unsentNote: entry.note } : {}),
  };
}

/**
 * Now, in ms, read every 5 s while `active` (a worker runs, or a message
 * waits): a message's "working" ends `PENDING_WORK_MS` after it. A clock
 * stopped behind a newer message only keeps it working longer, never less,
 * and that turns the clock back on.
 */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/**
 * Run `refetch` once when a worker stops running: its last reply may land
 * after the last read. `running`: the running workers' session ids, joined
 * with commas.
 */
function useRefetchWhenDone(running: string, refetch: () => unknown) {
  const before = useRef(running);
  useEffect(() => {
    const now = new Set(running.split(','));
    const ended = before.current.split(',').some((id) => id !== '' && !now.has(id));
    before.current = running;
    if (ended) void refetch();
  }, [running, refetch]);
}

/**
 * The threads whose worker stopped in the last `SETTLE_HOLD_MS`: the chat's
 * workers and its messages are two reads, so a worker can read as done before
 * its answer is here. The thread still counts as waiting for that moment
 * (`chatTimeline` drops it once it is answered), so the dots stay until the
 * answer takes their place.
 */
function useSettlingRoots(workers: readonly BotChatWorker[]): readonly string[] {
  const running = [...runningRoots(workers)].sort().join(',');
  const [state, setState] = useState<{ running: string; settling: readonly string[] }>({ running, settling: [] });
  if (state.running !== running) {
    const now = new Set(running.split(',').filter(Boolean));
    const ended = state.running.split(',').filter(Boolean);
    setState({ running, settling: [...new Set([...state.settling, ...ended])].filter((root) => !now.has(root)) });
  }
  const { settling } = state;
  useEffect(() => {
    if (settling.length === 0) return;
    const timer = setTimeout(() => setState((prev) => ({ ...prev, settling: [] })), SETTLE_HOLD_MS);
    return () => clearTimeout(timer);
  }, [settling]);
  return settling;
}

/** After Stop, when the chat reads its workers again: the run ends a moment after the answer to Stop (ms). */
const STOP_REREADS_MS = [400, 1_200, 2_500];

/** How long a decided ask keeps its thread waiting while its worker does not run yet (ms): the decision reaches it as a message. */
const DECIDED_HOLD_MS = 10_000;

/**
 * The ask the person decided last, for the thread that asked: they wait for
 * the Agent's next words as after a message of their own, though they wrote
 * none. `held`: decided a moment ago, so the worker may not run yet.
 */
function useDecidedAsk(asks: BotAskPlan, messages: readonly BotMessage[]): { decided: DecidedAsk | null; held: boolean } {
  const open = asks.sessions.flatMap((ask) => (ask.root ? [{ id: ask.item.id, root: ask.root }] : []));
  const key = open.map((ask) => ask.id).join(',');
  const [state, setState] = useState<{ key: string; open: typeof open; decided: DecidedAsk | null; held: boolean }>({ key, open, decided: null, held: false });
  // During render, as React allows: the card and the line that follows it swap in one frame.
  if (state.key !== key) {
    const left = state.open.find((ask) => !open.some((now) => now.id === ask.id));
    const seq = messages.reduce((max, message) => (message.author === 'agent' ? Math.max(max, message.seq) : max), 0);
    setState({ key, open, ...(left ? { decided: { rootId: left.root, seq }, held: true } : { decided: state.decided, held: state.held }) });
  }
  const { decided, held } = state;
  useEffect(() => {
    if (!held) return;
    const timer = setTimeout(() => setState((prev) => ({ ...prev, held: false })), DECIDED_HOLD_MS);
    return () => clearTimeout(timer);
  }, [decided, held]);
  return { decided, held };
}

/** Re-run `refetch` every `ms` while `active`. The callback is held in a ref: a re-render never restarts the interval. */
function usePoll(refetch: () => unknown, active: boolean, ms: number) {
  const latest = useRef(refetch);
  useEffect(() => {
    latest.current = refetch;
  }, [refetch]);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void latest.current(), ms);
    return () => clearInterval(timer);
  }, [active, ms]);
}

/** How long after an answer lands the chat reads its workers a second time: the run settles just after the post (ms). */
const SETTLE_REREAD_MS = 1_500;

/**
 * Read the chat's workers at once when the Agent answers a thread whose
 * worker still runs: the run settles right after its answer posts, and the
 * header's "Working" must not wait for the next poll. Once now, and once
 * `SETTLE_REREAD_MS` later for a settle that lands after the first read.
 */
function useRefetchWhenAnswered(messages: readonly BotMessage[], workers: readonly BotChatWorker[] | null | undefined, refetch: () => unknown) {
  const answered = useMemo(() => {
    const running = runningRoots(workers ?? undefined);
    if (running.size === 0) return '';
    const newest = new Map<string, BotMessage>();
    for (const message of messages) {
      const root = message.thread_root_id ?? message.message_id;
      if (running.has(root)) newest.set(root, message);
    }
    return [...newest.values()]
      .filter((message) => message.author === 'agent')
      .map((message) => message.message_id)
      .sort()
      .join(',');
  }, [messages, workers]);
  const latest = useRef(refetch);
  useEffect(() => {
    latest.current = refetch;
  }, [refetch]);
  useEffect(() => {
    if (!answered) return;
    void latest.current();
    const timer = setTimeout(() => void latest.current(), SETTLE_REREAD_MS);
    return () => clearTimeout(timer);
  }, [answered]);
}

/** What the conversation reads of an Agent's chat. */
interface ThreadedSource {
  /** Keys the main composer's draft: `agent-chat:<bot_id>`. */
  scope: string;
  /** The conversation's workers, running first. */
  workers: readonly BotChatWorker[] | undefined;
  /** The threads with no worker yet (`BotChat.waiting_thread_root_ids`). */
  waitingRoots?: readonly string[];
  /** The sessions this reader stopped, and when. */
  pressed?: ReadonlyMap<string, number>;
  /** Stop was accepted for these sessions. */
  onStopped?: (sessions: readonly string[]) => void;
  /** The ask the person decided last (`useDecidedAsk`). */
  decided?: DecidedAsk | null;
  /** People who write here: more than one draws other people's runs on the left. */
  memberCount: number;
  /** The viewer may post. */
  canPost: boolean;
  /** The main composer's placeholder: with nothing going on, while the Agent works, and while it waits on the person. */
  placeholder: string;
  workingPlaceholder: string;
  askPlaceholder: string;
  /** The Agent's name: whom a reply answers. */
  agentName: string;
  /** The Agent whose Scheduled list a reminder chip reads. */
  botId: string;
  /** The Agent whose read state the chat marks once its newest answer is on screen. */
  readBot: Pick<Bot, 'bot_id' | 'unread'>;
  /** The sessions the Agent started that run now, newest first. The newest is the working row when no thread works. */
  background?: readonly BotRun[];
  /** Every run of the chat, for what ended while the reader was away. */
  runs: readonly BotRun[];
  /** Open a session that works for this chat in the right panel. Absent: its line is plain text. */
  onOpenWork?: OpenWork;
  /** The conversation's top (`BotConversationEmpty`). */
  intro: (props: Omit<BotConversationEmptyProps, 'bot'>) => ReactNode;
  /** Sessions from before threads: their logs read above the first stored message. */
  history: readonly string[];
  /** The composer of the chat. */
  composer: (props: ThreadComposerProps) => ReactNode;
}

/** What the conversation hands its composer. */
interface ThreadComposerProps {
  scope: string;
  placeholder: string;
  disabled: boolean;
  history: readonly string[];
  onSend: (text: string, files: { path: string }[]) => void;
  /** Set while a worker of the chat runs: Send turns into Stop in an empty box. */
  onStop?: () => void;
}

/** A session the Agent started, in the chat's right panel. */
const openWorkInPanel: OpenWork = (sessionId, title) => {
  openInChatSidePanel({ kind: 'session', sessionId, title });
};

/**
 * The threaded Agent chat (`BotChat.workers` present): the stored messages,
 * with no session mounted for the chat. The main column is one conversation
 * (`chatTimeline`): every message and every post as it lands, then what the
 * Agent works on now. Messages form threads, each with its own worker, which
 * the person never sees as one: Reply on a message puts it over
 * the composer, and that send goes to the same worker. A send with no reply
 * continues the chat's last thread when that thread can take it, else starts
 * new work (`continue_thread`): the server says which in the stored message.
 * `layout` draws the page around it (`BotLayout`).
 */


export function BotThreadedChat({
  projectId,
  bot,
  chat,
  confirmed,
  refetchChat,
  linkedThreadId,
  onThreadShown,
  layout,
}: {
  projectId: string;
  bot: Bot;
  chat: BotChat;
  /** This mount's chat read has answered: sends are allowed. */
  confirmed: boolean;
  refetchChat: () => unknown;
  /** The thread a link or a notification names (`?thread=<root>`): the chat scrolls to its newest message once. */
  linkedThreadId: string | null;
  /** The linked thread is on screen (or is not in this chat): the link is done. */
  onThreadShown: () => void;
  /** The page around the chat. */
  layout: (main: ReactNode) => ReactNode;
}) {
  const t = useTranslations('botPage');
  const workers = useMemo(() => chat.workers ?? [], [chat.workers]);
  const runningIds = workers
    .filter((worker) => worker.status === 'running')
    .map((worker) => worker.session_id)
    .join(',');
  const running = runningIds !== '';
  const workerIds = useMemo(() => workers.map((worker) => worker.session_id), [workers]);
  const [clockOn, setClockOn] = useState(false);
  const now = useNow(clockOn);
  const stored = useBotMessages(projectId, bot.bot_id, { sessionIds: workerIds, live: clockOn });
  const send = useThreadedSend(projectId, bot, stored.messages, refetchChat);
  const { sending } = send;
  const dm = useMemo<BotMessagesView>(() => ({ ...stored, messages: withSending(stored.messages, sending) }), [stored, sending]);
  const settling = useSettlingRoots(workers);
  // Stop: the chat reads its workers again as the run ends, and says so at once.
  const [pressed, setPressed] = useState<ReadonlyMap<string, number>>(() => new Map());
  const onStopped = useCallback(
    (sessions: readonly string[]) => {
      const at = Date.now();
      setPressed((map) => new Map([...map, ...sessions.map((id) => [id, at] as const)]));
      for (const ms of STOP_REREADS_MS) setTimeout(() => void refetchChat(), ms);
    },
    [refetchChat],
  );
  const asks = useBotAskPlan(projectId, bot.bot_id, chat.workers);
  const { decided, held } = useDecidedAsk(asks, stored.messages);
  const waitingRoots = useMemo(
    () => {
      const stopped = new Set(workers.filter((worker) => endedByStop(worker, pressed)).map((worker) => worker.thread_root_id));
      return [...(chat.waiting_thread_root_ids ?? []), ...settling.filter((root) => !stopped.has(root)), ...(decided && held ? [decided.rootId] : [])];
    },
    [chat.waiting_thread_root_ids, settling, workers, pressed, decided, held],
  );
  // A person's message with no answer yet waits, after a reload too: keep reading until the Agent answers.
  const waiting = useMemo(() => anyThreadWaits(dm.messages, now, workers, pressed), [dm.messages, now, workers, pressed]);
  // A thread can wait longer than a message reads as waiting: the server's line keeps the chat reading.
  const busy = running || waiting || waitingRoots.length > 0;
  // The clock and the live read follow `busy`, which needs the messages they read: set during render, as React allows.
  if (busy !== clockOn) setClockOn(busy);
  // The chat's workers say which thread works: read them again while one runs, or a message waits for one.
  usePoll(refetchChat, busy, LIVE_CHAT_MS);
  // Somebody watches the dots: the answer must not sit on the server for a whole live read.
  usePoll(dm.refetch, waiting, FIRST_WORD_MS);
  // The answer comes in while the Agent writes it; its stored message then takes its place.
  const expecting = waiting || waitingRoots.length > 0;
  const writers = useMemo(() => liveSessions(workers, expecting), [workers, expecting]);
  // What it asks shows as soon as it asks, not at the next poll of what waits on the person.
  const v2 = useFeatureFlag(projectId, 'kortix_v2_ux').enabled === true;
  const queryClient = useQueryClient();
  // The Agent's sidebar row reads the same fact ("Waiting for you") from the Agents list.
  const readAsks = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: qk.project.needsYou(projectId) });
    void queryClient.invalidateQueries({ queryKey: qk.project.botLists(projectId) });
  }, [queryClient, projectId]);
  const live = useBotChatDrafts(projectId, writers, { messages: stored.messages, onPosted: dm.refetch, onAsked: readAsks });
  // The chat and the messages poll apart: a worker that ends after the last message read gets one more read.
  useRefetchWhenDone(runningIds, dm.refetch);
  useRefetchWhenDone(runningIds, readAsks);
  // And the other way: an answer that lands while its worker still reads as running re-reads the workers.
  useRefetchWhenAnswered(dm.messages, chat.workers, refetchChat);
  // The workers' sessions are this page's: their turn ends must not toast "Turn finished" over the chat.
  useWorkersOnScreen(workerIds);
  const mountSession = chat.session_id || workerIds[0] || null;
  // The Agent's folder is mounted only while its Drive folder is on.
  const agentFolder = bot.drive_enabled === false ? null : (bot.drive_path ?? null);
  const viewerId = useUiViewerId();
  // An answer can come with a change to the Agent's page ("Added it as a tab"): read the Agent with it, not at its next poll.
  const lastAnswerId = useMemo(() => dm.messages.findLast((message) => message.author === 'agent')?.message_id, [dm.messages]);
  const seenAnswerId = useRef(lastAnswerId);
  useEffect(() => {
    if (seenAnswerId.current === lastAnswerId) return;
    const first = seenAnswerId.current === undefined;
    seenAnswerId.current = lastAnswerId;
    if (first) return;
    void queryClient.invalidateQueries({ queryKey: qk.project.bot(projectId, bot.bot_id) });
    // The answer can name a change request it opened: what waits on the person is read with it too.
    readAsks();
  }, [lastAnswerId, queryClient, projectId, bot.bot_id, readAsks]);
  // A 1:1 has two folders, the viewer's and the Agent's: a file in them opens before any session starts.
  const knownMounts = useCallback(async () => {
    const drive = await queryClient.fetchQuery(projectDriveQueryOptions(projectId, viewerId));
    const mount = (mountPath: string, subdir: string | null) => (subdir ? [{ driveId: drive.driveId, mountPath, subdir }] : []);
    return [...mount(ME_MOUNT, drive.personalFolder), ...mount(AGENT_MOUNT, agentFolder)];
  }, [queryClient, projectId, viewerId, agentFolder]);
  const history = useMemo(() => {
    const own = new Set(workers.map((worker) => worker.session_id));
    // The chat's session from before threads still holds its history: it reads as the newest older session.
    return [...new Set([...(chat.session_id && !own.has(chat.session_id) ? [chat.session_id] : []), ...chat.previous_session_ids])];
  }, [workers, chat.session_id, chat.previous_session_ids]);
  // The runs the header and the sidebar read already: no second request. `live`: the first session a worker starts shows while it works.
  const { data: runs, refetch: refetchRuns } = useBotRuns(projectId, bot.bot_id, { live: busy });
  useRefetchWhenDone(runningIds, refetchRuns);
  const background = useMemo(() => (runs ?? NO_RUNS).filter((run) => run.trigger === 'child' && run.status === 'running'), [runs]);
  const source = useMemo<ThreadedSource>(
    () => ({
      scope: agentChatScope(bot.bot_id),
      workers: chat.workers ?? undefined,
      waitingRoots,
      pressed,
      onStopped,
      decided,
      memberCount: chat.member_count,
      canPost: bot.access.use,
      placeholder: t('chat.placeholder', { name: bot.name }),
      workingPlaceholder: t('chat.placeholderWorking'),
      askPlaceholder: t('chat.placeholderAsk'),
      agentName: bot.name,
      botId: bot.bot_id,
      readBot: bot,
      intro: (props) => <BotConversationEmpty bot={bot} {...props} />,
      background,
      runs: runs ?? NO_RUNS,
      // The Agent's panel shows a live session (`kortix_v2_ux`). Without it, only My Kortix's started line opens its work.
      onOpenWork: v2 || bot.builtin === true ? openWorkInPanel : undefined,
      history,
      composer: (props) => (
        // The Agent's model sits inside the card, before the voice button.
        <>
          <ReviewSettings suggest waiting={asks.work.length > 0} projectId={projectId} bot={bot} />
        <AgentMessageComposer
          projectId={projectId}
          agentName={bot.bot_id}
          agentFolder={agentFolder}
          prefillKey={agentComposerKey(projectId, bot.bot_id)}
          modelSwitcher={<BotModelSwitcher projectId={projectId} bot={bot} />}
          remindSession={newestSession(chat.workers)}
          {...props}
        />
        </>
      ),
    }),
    [bot, chat.workers, waitingRoots, pressed, onStopped, decided, chat.member_count, t, history, projectId, agentFolder, background, runs, asks.work.length, v2],
  );

  const main = (
    <ThreadedConversation
      projectId={projectId}
      source={source}
      dm={dm}
      live={live}
      send={send}
      confirmed={confirmed}
      linkedThreadId={linkedThreadId}
      onThreadShown={onThreadShown}
      now={now}
      asks={asks}
    />
  );
  return (
    // No session: a reply's "Remind me" has no chat session to set a reminder on, so it does not show.
    <ProjectScope projectId={projectId}>
      <SessionDriveFilesScope projectId={projectId} sessionId={mountSession} knownMounts={knownMounts} />
      {layout(main)}
    </ProjectScope>
  );
}

/** The workers' sessions are on screen: their turn ends do not toast "Turn finished" over the chat. */
function useWorkersOnScreen(workerIds: readonly string[]) {
  const workerKey = workerIds.join(',');
  useEffect(() => {
    const offs = workerKey.split(',').filter(Boolean).map((id) => markSessionOnScreen(id));
    return () => offs.forEach((off) => off());
  }, [workerKey]);
}

/**
 * The main column: the whole conversation (`chatTimeline`), then the composer,
 * which posts a reply when Reply set one, else a message that continues the
 * chat's last thread when it can.
 */
function ThreadedConversation({
  projectId,
  source,
  dm,
  live,
  send,
  confirmed,
  linkedThreadId,
  onThreadShown,
  now,
  asks,
}: {
  projectId: string;
  source: ThreadedSource;
  dm: BotMessagesView;
  /** The answers the Agent writes now (`useBotChatDrafts`). */
  live: BotChatDrafts;
  send: ThreadedSend;
  confirmed: boolean;
  linkedThreadId: string | null;
  onThreadShown: () => void;
  /** The chat's clock (`useNow`): it moves while something works or waits. */
  now: number;
  /** What waits on the person (`useBotAskPlan`). */
  asks: BotAskPlan;
}) {
  const t = useTranslations('botPage');
  const viewerId = useUiViewerId();
  const memberCount = source.memberCount;
  const shared = memberCount > 1;
  const canChat = source.canPost;
  const senderName = useCallback(
    (item: ConversationItem) => (item.kind === 'person' && showSender(item, viewerId, memberCount) ? item.sender?.name || null : null),
    [viewerId, memberCount],
  );
  const workers = source.workers;
  const { failures, post, resend } = send;
  const suggestionsAt = useBotSuggestionsRequestedAt(projectId, source.botId).data ?? null;
  const { background, waitingRoots, decided, pressed, onStopped } = source;
  // Finished work asks once: a new message, or its ×, puts the card away. Needs you keeps the row.
  const work = useAskingReviews(asks.work, reviewOfItem, lastWroteAt(dm.messages, dm.hasOlder));
  const behind = useMemo(() => replySessions(dm.messages, source.runs), [dm.messages, source.runs]);
  const shown = useMemo<ConversationItem[]>(() => {
    // While the Agent looks for suggestions, what it writes is for the Tasks panel, unless the person wrote since.
    const suggesting = suggestionsAt !== null && now - suggestionsAt < BOT_SUGGESTIONS_WAIT_MS && !dm.messages.some((message) => message.author === 'person' && Date.parse(message.created_at) > suggestionsAt);
    const items: ConversationItem[] = chatTimeline({ messages: dm.messages, workers, waitingRoots, pressed, decided, now, background, drafts: suggesting ? [] : live.drafts, adopted: live.adopted }).map((item) => {
      const sessions = item.kind === 'bot' ? behind.get(storedIdOf(item) ?? '') : undefined;
      return sessions ? { ...item, sessions } : item;
    });
    const working = (item: ConversationItem) => item.kind === 'working';
    // What asks the person says that the Agent waits: no working line beside it.
    const sentAt = dm.messages.findLast((message) => message.author === 'person')?.created_at ?? null;
    const works = items.filter((item) => item.kind === 'working' && !workWaitsOnAsk(item, asks, sentAt));
    // What works now stays last, under a message that did not send.
    return [...items.filter((item) => !working(item)), ...failures.map((entry) => failedItem(entry, viewerId)), ...works];
  }, [dm.messages, live, workers, now, behind, failures, viewerId, background, waitingRoots, pressed, decided, asks, suggestionsAt]);
  const workRow = shown.findLast((item) => item.kind === 'working');
  // What the reader can miss: a working row is no message.
  const posted = useMemo(() => shown.filter((item) => item.kind !== 'working'), [shown]);
  const introduced = !dm.hasOlder && source.history.length === 0;
  const rows = useMemo(() => {
    const list = conversationRows(shown, viewerId, shared);
    // The introduction opens the chat with its own time: a first message soon after it needs no second one.
    const greeted = introduced ? readGreeted({ project_id: projectId, bot_id: source.botId }) : null;
    const first = list[0];
    const soon = greeted && first?.type === 'time' && Math.abs(Date.parse(first.at) - Date.parse(greeted)) < GROUP_GAP_MS;
    return soon ? list.slice(1) : list;
  }, [shown, viewerId, shared, introduced, projectId, source.botId]);

  const { scrollRef, contentRef, onScroll, unseen, far, away, atEnd, follow, jump, keepPlace, reveal } = useConversationScroll(posted, posted.length !== shown.length);
  const loaded = !dm.isLoading;
  const loadReveal = useLoadReveal(dm.isLoading);
  const enter = useEnteringKeys(shown, loaded);
  const { sinceKey, digest } = useAwayDigest({ botId: source.botId, messages: dm.messages, loaded, runs: source.runs, waiting: asks.sessions.length + asks.access.length + asks.work.length });
  const unread = useUnreadMarker(posted, loaded, atEnd, sinceKey, digest);
  // Read once the newest Agent message, in any thread, is on screen.
  const lastReplyKey = newestAgentKey(dm.messages);
  const markSeen = useMarkReadWhenSeen(projectId, source.readBot, lastReplyKey, loaded, atEnd);
  const onScrollAndSee = useCallback(() => {
    onScroll();
    markSeen();
  }, [onScroll, markSeen]);

  const messages = dm.messages;
  const mainRef = useRef<HTMLDivElement>(null);
  const dockRef = useComposerDock();
  // Scroll to a message of the chat, and mark where the eye lands.
  const scroller = useRef<HTMLDivElement | null>(null);
  const content = useRef<HTMLDivElement | null>(null);
  const setScroller = useCallback(
    (node: HTMLDivElement | null) => {
      scroller.current = node;
      scrollRef(node);
    },
    [scrollRef],
  );
  const setContent = useCallback(
    (node: HTMLDivElement | null) => {
      content.current = node;
      contentRef(node);
    },
    [contentRef],
  );
  const showMessage = useCallback(
    (messageId: string) => {
      const node = mainRef.current?.querySelector<HTMLElement>(`[data-item-key="${CSS.escape(dmKey(messageId))}"]`);
      if (!node) return undefined;
      ringMessage(node);
      return reveal(node);
    },
    [reveal],
  );

  // A jump to a quoted message turns the scroll button into the way back to where the reader was, for a moment.
  // From the end there is nothing to add: the scroll button goes there already.
  const [place, setPlace] = useState<{ top: number; up: boolean } | null>(null);
  useEffect(() => {
    if (!place) return;
    const timer = setTimeout(() => setPlace(null), BACK_MS);
    return () => clearTimeout(timer);
  }, [place]);
  const jumpTo = useCallback(
    (messageId: string) => {
      const top = scroller.current?.scrollTop ?? 0;
      const fromEnd = atEnd.current;
      if (!showMessage(messageId)) return;
      // The list moves a frame later: compare then, for whether it moved and which way back is.
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          const now = scroller.current?.scrollTop ?? 0;
          setPlace(fromEnd || Math.abs(now - top) < 2 ? null : { top, up: top < now });
        }),
      );
    },
    [showMessage, atEnd],
  );
  const goBack = useCallback(() => {
    if (place) scroller.current?.scrollTo({ top: place.top });
    setPlace(null);
  }, [place]);
  const [findTab, setFindTab] = useChatFind();
  const marks = useMemo(() => railItems(messages), [messages]);
  const messageText = useCallback(
    (messageId: string) => {
      const message = messages.find((entry) => entry.message_id === messageId);
      return message ? plainWords(message) : null;
    },
    [messages],
  );

  // The message the next send answers: Reply sets it, the composer's chip clears it, a send takes it along.
  const [replyTo, setReplyTo] = useState<ThreadReplyTarget | null>(null);
  const agentName = source.agentName;
  // Words picked out of a message: the quote is those words, and the send goes to that message's thread.
  const replyToWords = useCallback(
    (key: string, text: string) => {
      const message = messages.find((entry) => dmKey(entry.message_id) === key);
      if (!message) return;
      setReplyTo({ key: `${key}:${text}`, rootId: message.thread_root_id ?? message.message_id, author: message.author === 'agent' ? agentName : null, quote: replyExcerpt(text) });
      focusBotComposer();
    },
    [messages, agentName],
  );
  const startReply = useCallback(
    (item: ConversationItem) => {
      if (item.kind !== 'bot' && item.kind !== 'person') return;
      const id = storedIdOf(item);
      if (!id) return;
      const own = item.kind === 'bot' ? markdownToPlainText(postWords(item.text)) : parseReply(item.text).text;
      setReplyTo({
        key: item.key,
        rootId: messages.find((message) => message.message_id === id)?.thread_root_id ?? id,
        author: item.kind === 'bot' ? agentName : item.sender && item.sender.id !== viewerId ? item.sender.name : null,
        quote: replyExcerpt(own),
      });
      focusBotComposer();
    },
    [messages, agentName, viewerId],
  );
  const writeAgain = useCallback((text: string) => {
    useSessionComposerPrefillStore.getState().setPrefill(agentComposerKey(projectId, source.botId), text, undefined, 'replace');
    focusBotComposer();
  }, [projectId, source.botId]);
  useFileQuotes(({ name, text }) => {
    if (canChat) writeAgain(`${t('chat.aboutFile', { name })}\n${text.split('\n').map((line) => `> ${line}`).join('\n')}\n\n`);
  });
  // The same question once more, in its own thread: the first answer keeps its place above.
  const askAgain = useCallback(
    (item: ConversationItem) => {
      const id = storedIdOf(item);
      const at = messages.findIndex((message) => message.message_id === id);
      const answer = messages[at];
      if (!answer) return;
      const root = answer.thread_root_id ?? answer.message_id;
      const question = messages.slice(0, at).findLast((message) => message.author === 'person' && (message.thread_root_id ?? message.message_id) === root);
      if (!question) return;
      follow();
      const files = (question.files ?? []).map((file) => ({ path: file.path }));
      post({ text: question.text, ...(files.length ? { files } : {}) });
    },
    [messages, follow, post],
  );
  const linkOf = useCallback(
    (item: ConversationItem) => {
      const id = (item.kind === 'bot' && item.messageId) || (item.key.startsWith('dm:') ? item.key.slice(3) : null);
      return id ? messageLink(id) : null;
    },
    [],
  );
  const groupProps = useMemo(
    () => ({
      enter,
      workHref: '',
      sessionId: '',
      botId: source.botId,
      agentName,
      onReply: canChat ? startReply : undefined,
      senderName,
      onShowMessage: jumpTo,
      onOpenWork: source.onOpenWork,
    }),
    [enter, source.botId, agentName, canChat, startReply, senderName, jumpTo, source.onOpenWork],
  );
  const notRight = useCallback(
    (item: ConversationItem) => {
      startReply(item);
      writeAgain(`${t('chat.notRightStart')} `);
    },
    [startReply, writeAgain, t],
  );
  const latest = useRef({ messageText, askAgain, notRight });
  useEffect(() => {
    latest.current = { messageText, askAgain, notRight };
  });
  const canSend = canChat && confirmed;
  // One set until a file is sent again, so a new message alone redraws no row.
  const resentKey = resentFiles(messages);
  const resent = useMemo(() => new Set(resentKey.split('\0')), [resentKey]);
  const chatActions = useMemo<ChatActions>(
    () => ({
      messageText: (id) => latest.current.messageText(id),
      sentBefore: (path, messageId) => resent.has(`${messageId}\n${path}`),
      linkOf,
      ...(canSend ? { useAgain: writeAgain, askAgain: (item) => latest.current.askAgain(item), notRight: (item) => latest.current.notRight(item) } : {}),
    }),
    [linkOf, writeAgain, canSend, resent],
  );
  const resendIfAllowed = canChat && confirmed ? resend : undefined;

  const history = source.history;

  // A link to a thread (a notification): its newest message, read from the older pages when it is not here yet.
  const { hasOlder, isLoadingOlder, loadOlder } = dm;
  // Older pages read for the link on screen: a page that fails, or a thread of another chat, ends the search.
  const linkReads = useRef({ thread: '', pages: 0 });
  useEffect(() => {
    if (!linkedThreadId || !loaded) return;
    if (linkReads.current.thread !== linkedThreadId) linkReads.current = { thread: linkedThreadId, pages: 0 };
    // A link to one message (`messageLink`) names it; a link to a thread goes to the thread's newest.
    const one = linkedThreadId.startsWith(MESSAGE_LINK) ? linkedThreadId.slice(MESSAGE_LINK.length) : null;
    const newest = messages.findLast((message) => (one ? message.message_id === one : message.message_id === linkedThreadId || message.thread_root_id === linkedThreadId));
    if (!newest && hasOlder && linkReads.current.pages < LINK_PAGES_MAX) {
      if (!isLoadingOlder) {
        linkReads.current.pages += 1;
        void loadOlder();
      }
      return;
    }
    // A post that only hands over files has its cards as the target; a hidden notice has none, so its thread's root stands in.
    if (newest && !showMessage(newest.message_id)) showMessage(linkedThreadId);
    onThreadShown();
  }, [linkedThreadId, loaded, messages, hasOlder, isLoadingOlder, loadOlder, showMessage, onThreadShown]);

  // The button that names an ask goes to its card, and takes the keyboard there.
  const openAsk = useCallback(() => {
    jump();
    requestAnimationFrame(() => mainRef.current?.querySelector<HTMLElement>('[data-worker-ask] :is(button, input, textarea, [tabindex])')?.focus({ preventScroll: true }));
  }, [jump]);

  const onSend = useCallback(
    (text: string, files: { path: string }[]) => {
      follow();
      // The quote says which message of the thread is meant, to the Agent and in the bubble.
      // A plain message continues the chat's last thread when it can, so small talk stays in one session.
      const where = replyTo ? { thread_root_id: replyTo.rootId } : { continue_thread: true };
      post({ text: replyTo?.quote ? withReply(replyTo.quote, text) : text, ...where, ...(files.length ? { files } : {}) });
      setReplyTo(null);
    },
    [follow, post, replyTo],
  );
  const stop = useStopBotWork(projectId, source.botId);
  const { mutate: stopWork } = stop;
  const runningSessions = useMemo(() => (workers ?? []).filter((worker) => worker.status === 'running').map((worker) => worker.session_id), [workers]);
  const onStop = useMemo(
    () => (canChat && runningSessions.length > 0 ? () => stopWork(runningSessions, { onSuccess: () => onStopped?.(runningSessions), onError: () => errorToast(t('chat.stopFailed')) }) : undefined),
    [canChat, runningSessions, stopWork, onStopped, t],
  );
  const promptHistory = useMemo(
    () => dm.messages.filter((m) => m.author === 'person' && (!m.user_id || m.user_id === viewerId)).map((m) => m.text),
    [dm.messages, viewerId],
  );

  // A starter card sends as the composer does.
  const start = useCallback((text: string) => onSend(text, []), [onSend]);

  if (dm.isLoading) {
    return <BotChatSkeleton />;
  }
  if (dm.isError && dm.messages.length === 0) {
    return (
      <ErrorState
        size="sm"
        className="flex-1 py-16"
        title={t('chat.openFailed')}
        description={t('chat.openFailedDescription')}
        action={
          <Button variant="outline" onClick={() => void dm.refetch()}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  }

  const empty = shown.length === 0 && history.length === 0;
  // A viewer who cannot answer here gets the way to the finished work instead of its card.
  const askCards = (
    <div data-worker-ask="" className="contents">
      <BotAskCards projectId={projectId} plan={canChat ? asks : { ...asks, pages: [...asks.work, ...asks.pages] }} />
      {canChat ? (
        <div className="w-full empty:hidden">
          <BotReviewCard projectId={projectId} items={work} />
        </div>
      ) : null}
    </div>
  );
  // One card at a time: the next question follows the answer.
  const ask = asks.sessions[0] ?? null;
  const access = asks.access[0] ?? null;
  const askKind = ask ? askKindOf(ask.item) : null;
  const questions = asks.sessions.filter((entry) => askKindOf(entry.item) === 'question').length;
  // What waits on the person comes first, then what the Agent does now.
  const placeholder = ask || access ? source.askPlaceholder : workRow ? source.workingPlaceholder : source.placeholder;
  const scrollStatus: ScrollToLatestStatus =
    askKind === 'question' ? 'question' : askKind ? 'permission' : access ? 'access' : posted.length !== shown.length || live.drafts.length > 0 ? 'working' : canChat && work.length > 0 ? 'review' : 'idle';
  return (
    <ChatActionsContext.Provider value={chatActions}>
    <ComposerDropZone className="flex min-h-0 flex-1 flex-col">
    <div ref={mainRef} data-composer-chat="" className={cn('@container/botchat relative flex min-h-0 flex-1 flex-col', loadReveal)}>
      <div
        ref={setScroller}
        data-chat-scroller=""
        data-reopen-scroll={`chat:agent:${source.botId}`}
        onScroll={onScrollAndSee}
        // `relative`: the hidden labels in the messages stay inside. Placed against the page, they made it taller, and a jump to a message slid the header away.
        className="relative min-h-0 flex-1 overflow-y-auto"
      >
        {empty ? (
          <div className={cn(COLUMN, 'flex flex-col gap-4 pt-24', DOCK_CLEARANCE)}>
            {source.intro({ empty: true, ready: confirmed, onStart: canChat ? start : undefined })}
            {askCards}
          </div>
        ) : (
          <div ref={setContent} className={cn(COLUMN, 'flex flex-col gap-4 pt-24', DOCK_CLEARANCE)}>
            <>
              {/* The intro opens the chat, above any history: an older chat whose log reads empty still has a top. */}
              {!dm.hasOlder ? source.intro({}) : null}
              {dm.hasOlder ? (
                <EarlierButton loading={dm.isLoadingOlder} load={dm.loadOlder} keepPlace={keepPlace} />
              ) : history.length > 0 ? (
                // The chat from before threads: its sessions' logs, up to the first stored message.
                <BotEarlierSessions
                  projectId={projectId}
                  sessionIds={history}
                  senderName={senderName}
                  runs={NO_RUNS}
                  shared={shared}
                  before={dm.messages[0]?.created_at ?? null}
                />
              ) : null}
              {rows.map((row) => (
                <Fragment key={row.key}>
                  {row.type === 'group' && row.items[0]?.key === unread.key ? <UnreadLine marker={unread} /> : null}
                  <RowView row={row} {...groupProps} typing={false} unread={unread} resend={resendIfAllowed} />
                </Fragment>
              ))}
              {askCards}
            </>
          </div>
        )}
      </div>
      <ScrollDay scroller={scroller} />
      {/* The rail needs the gutter beside the column. */}
      <MessageRail items={marks} attribute="data-item-key" scrollRef={scroller} contentRef={content} className="@5xl/botchat:block" />
      {canChat ? <SelectionReply areaRef={mainRef} onReply={replyToWords} /> : null}
      {findTab ? <ChatFind dm={dm} tab={findTab} onTab={setFindTab} onClose={() => setFindTab(null)} onShow={jumpTo} /> : null}
      <div className="absolute inset-x-0 bottom-0">
        {/* No colour behind the message box: messages scroll out under it. Only the strip below its middle is covered, so none shows under its edge. */}
        <div aria-hidden className="bg-background pointer-events-none absolute inset-x-0 bottom-0 h-9" />
        <div ref={dockRef} className={cn(COLUMN, 'relative pb-4')}>
          <ScrollButton
            unseen={unseen}
            far={far}
            away={away}
            status={scrollStatus}
            questionCount={questions}
            onClick={ask || access ? openAsk : jump}
            onBack={place ? goBack : undefined}
            backUp={place?.up}
          />
          {canChat ? (
            <ReplyComposer replyTo={replyTo} onReplyChange={setReplyTo}>
              {source.composer({ scope: source.scope, placeholder, disabled: !confirmed, history: promptHistory, onSend, onStop })}
            </ReplyComposer>
          ) : (
            <ClosedComposer />
          )}
        </div>
      </div>
    </div>
    </ComposerDropZone>
    </ChatActionsContext.Provider>
  );
}

/** How long the way back to where the reader was stays (ms). */
const BACK_MS = 6_000;

/** What a link to one message starts with, in the chat's `?thread=`. */
const MESSAGE_LINK = 'message:';

/** The address of one message of the open chat. */
function messageLink(messageId: string): string {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('thread', `${MESSAGE_LINK}${messageId}`);
  return url.toString();
}

/** How long the ring around a message the chat jumped to stays, its fade included (ms). */
const RING_MS = 1_200;

/** The focus ring around a message's bubble for a moment: where the eye lands after a jump. It moves nothing, so reduced motion keeps it. */
function ringMessage(node: HTMLElement) {
  const target = node.querySelector<HTMLElement>('[data-slot=bubble]') ?? node;
  const ring = '0 0 0 2px var(--background), 0 0 0 4px var(--ring)';
  // A second jump to the same message starts its ring again.
  for (const running of target.getAnimations?.() ?? []) if (running.id === 'message-ring') running.cancel();
  target.animate?.([{ boxShadow: ring }, { boxShadow: ring, offset: 0.75 }, { boxShadow: '0 0 0 2px transparent, 0 0 0 4px transparent' }], {
    id: 'message-ring',
    duration: RING_MS,
    easing: 'ease-out',
  });
}

/** The row key of the newest Agent message in any thread; null while there is none. */
function newestAgentKey(messages: readonly BotMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) if (messages[i]!.author === 'agent') return dmKey(messages[i]!.message_id);
  return null;
}

/**
 * A chat message holds 20,000 characters (`BOT_LIMITS.message_text_max`), so a
 * longer paste goes out as a file, with room left for what is typed around it.
 */
const PASTE_INLINE_MAX_BYTES = 15_000;
/** Older pages read to find a linked thread, at most. */
const LINK_PAGES_MAX = 10;

/** The files an Agent sent more than once, as `message_id` and path of each later send, in one string. Pure. */
export function resentFiles(messages: readonly BotMessage[]): string {
  const sent = new Set<string>();
  const again: string[] = [];
  for (const message of messages) {
    if (message.author !== 'agent') continue;
    for (const { path } of message.files ?? []) (sent.has(path) ? again.push(`${message.message_id}\n${path}`) : sent.add(path));
  }
  return again.join('\0');
}

/** The session of the chat's newest worker; null before the first one. */
const newestSession = (workers: BotChat['workers'] = []): string | null =>
  workers.reduce<(typeof workers)[number] | null>((newest, worker) => (!newest || worker.created_at > newest.created_at ? worker : newest), null)?.session_id ?? null;

/**
 * The composer of a threaded chat: the session composer's card (editor,
 * paste, dictation, send) with no session behind it. A send posts the text
 * and its files as the paths the Agent's session reads (`files: [{ path }]`).
 * A Drive file picked with `@` is sent from where the session mounts it: the
 * sender's folder at `/drives/me`, the Agent's folder at `/drives/agent`.
 * With Drive on, a file from the device (Upload, ⌘U, drop, paste) is first
 * uploaded to `<my folder>/Uploads/<stamp>/`, one folder per send. With Drive
 * off the composer offers no way to add one (`hideUpload`). A failed upload
 * keeps the draft. The draft is kept per chat (`scope`).
 */
function AgentMessageComposer({
  projectId,
  agentName,
  agentFolder,
  scope,
  placeholder,
  disabled,
  history,
  onSend,
  onStop,
  modelSwitcher,
  prefillKey,
  remindSession,
}: ThreadComposerProps & {
  /** Takes a draft from outside the box: Quick Entry, files dropped on the Agent's row, "Use again". */
  prefillKey: string;
  /** The session `/remind` writes to: the newest one of this chat. Null: none started yet. */
  remindSession: string | null;
  projectId: string;
  agentName: string;
  /** The Agent's model control, drawn in the card before the voice button. */
  modelSwitcher?: ReactNode;
  /** The Agent's Drive folder its sessions mount at `/drives/agent`; null: none (off). */
  agentFolder: string | null;
}) {
  const t = useTranslations('botPage.chat');
  const draftScope = useMemo(() => ({ kind: 'session' as const, sessionId: scope }), [scope]);
  const mentions = useAgentMentions(projectId, agentName);
  const prefill = useSessionPrefill(prefillKey);
  const clearPrefill = useCallback((id: number) => useSessionComposerPrefillStore.getState().clearPrefill(prefillKey, id), [prefillKey]);
  const drivesOn = useFeatureFlag(projectId, 'drives').enabled;
  const viewerId = useUiViewerId();
  const queryClient = useQueryClient();
  const { uploads, upload } = useSendUploads();
  const locale = useLocale();
  const remind = useCreateSessionReminder(projectId, remindSession ?? '');
  // A reminder belongs to a session, so the row waits for the first one.
  const menuRows = useMemo(() => (remindSession ? [{ id: 'remind', label: t('remindMe'), icon: <BellIcon />, insertText: '/remind ' }] : undefined), [remindSession, t]);
  const setReminder = remind.mutateAsync;
  const handleSend = useCallback(
    async (text: string, files?: AttachedFile[], mentions?: TrackedMention[], attachments?: AttachmentSubmission) => {
      if (isRemind(text)) {
        // A throw keeps the draft, so the person can correct the time.
        const command = readRemind(text, new Date());
        if (!command || !remindSession) {
          errorToast(t(command ? 'remindNoChat' : 'remindUnread'), { description: command ? undefined : t('remindHow') });
          throw new Error('remind_unread');
        }
        try {
          await setReminder({ prompt: t('remindPrompt', { text: command.text || t('remindThisChat') }), at: command.at.toISOString() });
        } catch (error) {
          errorToast(t('reminderFailed'));
          throw error;
        }
        successToast(t('reminderSet', { time: new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(command.at) }), { compact: true });
        return;
      }
      const picked = files ?? [];
      const refuse = (): never => {
        errorToast(t('driveFilesOnly'));
        throw new Error('drive_files_only');
      };
      // A link (remote file) has no Drive path and nothing to upload.
      if (picked.some((file) => file.kind !== 'local')) refuse();
      const local = picked.filter((file) => file.kind === 'local');
      let personalFolder: string | null = null;
      let driveId: string | null = null;
      if (local.length > 0) {
        if (!drivesOn) refuse();
        try {
          const drive = await queryClient.fetchQuery(projectDriveQueryOptions(projectId, viewerId));
          personalFolder = drive.personalFolder;
          driveId = drive.driveId;
        } catch {
          errorToast(t('uploadFailed'));
          throw new Error('drive_unavailable');
        }
      }
      const folders = { personalFolder, agentFolder };
      // Refuse an unmounted Drive pick before anything uploads.
      if (local.some((file) => file.drivePath && !boxPathOf(file.drivePath, folders))) refuse();
      const toUpload = local.filter((file) => !file.drivePath && !sentWhereItIs(file.contextPath));
      if (toUpload.length > 0 && (!personalFolder || !driveId)) {
        errorToast(t('uploadFailed'));
        throw new Error('drive_unavailable');
      }
      const folder = toUpload.length > 0 ? uploadFolderOf(personalFolder!, new Date()) : '';
      const taken = new Set<string>();
      let drivePaths: string[];
      try {
        const named = local.map((file) => {
          if (file.drivePath) return { file, path: file.drivePath };
          if (sentWhereItIs(file.contextPath)) return { file, path: file.contextPath };
          // Two files with one name in one send: number the later one.
          let name = file.file.name || 'file';
          for (let n = 2; taken.has(name); n += 1) name = `${n}-${file.file.name || 'file'}`;
          taken.add(name);
          return { file, path: `${folder}/${name}` };
        });
        // Each file says how far it is over the message box; one that fails waits there for Retry.
        await upload(named.filter(({ file }) => toUpload.includes(file)).map(({ file, path }) => ({ name: file.file.name || 'file', send: (onProgress) => uploadDriveFile(driveId!, path, file.file, { onProgress }) })));
        drivePaths = named.map(({ path }) => path);
      } catch {
        errorToast(t('uploadFailed'));
        throw new Error('upload_failed');
      }
      const paths = drivePaths.map((path) => (sentWhereItIs(path) ? path : boxPathOf(path, folders)));
      if (paths.some((path) => path === null)) refuse();
      // A picture attached from the chat is named by where it came from. The Agent reads the copy this send carries.
      const placed = mentions?.map((mention) => {
        const at = mention.kind === 'file' ? local.findIndex((file) => file.contextPath === mention.label) : -1;
        return at < 0 ? mention : { ...mention, path: paths[at]! };
      });
      onSend(appendMentionRefs(text.trim(), placed), paths.map((path) => ({ path: path! })));
      attachments?.release();
    },
    [agentFolder, drivesOn, onSend, projectId, queryClient, remindSession, setReminder, locale, t, upload, viewerId],
  );
  return (
    <>
    <UploadStatus uploads={uploads} />
    <SessionChatInput
      inline
      cardClassName={BOT_CARD_CLASS}
      {...mentions}
      projectId={projectId}
      draftScope={draftScope}
      hideAgentPicker
      hideModelPicker
      hideContextMeter
      toolbarSlot={modelSwitcher}
      hideUpload={!drivesOn}
      pasteInlineMaxBytes={PASTE_INLINE_MAX_BYTES}
      disabled={disabled}
      promptHistory={history}
      underbarPlacement="inline"
      slashMenuPlacement="above"
      parentClassName="max-w-none px-0"
      placeholder={placeholder}
      hint={placeholder}
      isBusy={!!onStop}
      canStop={!!onStop}
      onStop={onStop}
      prefill={prefill ? { ...prefill, mode: prefill.mode ?? 'merge' } : null}
      onPrefillApplied={clearPrefill}
      menuRows={menuRows}
      onSend={handleSend}
    />
    </>
  );
}
