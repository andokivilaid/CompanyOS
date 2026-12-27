'use client';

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
  useSendBotMessage,
  useSession,
  type BotMessageDraft,
  type BotMessagesView,
  type KortixSendError,
} from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { openInChatSidePanel } from '../../internal/stores/chat-side-panel-store';
import { SessionDriveFilesScope } from '../../internal/files/session-drive-files';
import { ProjectScope } from '../../internal/project-scope';
import { randomUUID } from '../../internal/lib/utils/random-uuid';
import { markSessionOnScreen } from '../../internal/lib/web-notifications';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import { errorToast } from '../../primitives/toast';
import { UiLink as Link, useUiViewerId } from '../../providers/ui-provider';
import type { AttachmentSubmission } from '../../session/composer/attachment-submission';
import { SessionChatInput, type AttachedFile, type TrackedMention } from '../../session/composer/session-chat-input';
import { appendMentionRefs } from '../../internal/lib/project-preamble';
import { markdownToPlainText } from '../spaces/space-timeline';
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
import { dmKey } from './bot-conversation-dm';
import { BotConversationEmpty, readGreeted, type BotConversationEmptyProps } from './bot-conversation-empty';
import { conversationRows, GROUP_GAP_MS, parseReply, postWords, replyExcerpt, showSender, withReply, type ConversationItem } from './bot-conversation-items';
import { RowView, UnreadLine } from './bot-conversation-rows';
import { anyThreadWaits, chatTimeline, type DecidedAsk, liveSessions, runningRoots, withSending } from './bot-conversation-threads';
import { askKindOf, BotAskCards, useBotAskPlan } from './bot-ask-cards';
import { BotReviewCard } from './bot-review-card';
import { type BotAskPlan, workWaitsOnAsk } from './bot-ask-plan';
import type { ScrollToLatestStatus } from '../../session/thread/scroll-to-latest-button';
import { BotEarlierSessions } from './bot-earlier-sessions';
import { AGENT_MOUNT, boxPathOf, ME_MOUNT, uploadFolderOf } from './bot-file-paths';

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
  /** The ask the person decided last (`useDecidedAsk`). */
  decided?: DecidedAsk | null;
  /** People who write here: more than one draws other people's runs on the left. */
  memberCount: number;
  /** The viewer may post. */
  canPost: boolean;
  /** The main composer's placeholder. */
  placeholder: string;
  /** The Agent's name: whom a reply answers. */
  agentName: string;
  /** The Agent whose Scheduled list a reminder chip reads. */
  botId: string;
  /** The Agent whose read state the chat marks once its newest answer is on screen. */
  readBot: Pick<Bot, 'bot_id' | 'unread'>;
  /** The sessions the Agent started that run now, newest first. The newest is the working row when no thread works. */
  background?: readonly BotRun[];
  /** Open a session the Agent started in the right panel: My Kortix only (`bot.builtin`). Absent: the started line is plain text. */
  onOpenWork?: (sessionId: string, title: string) => void;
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
}

/** A session the Agent started, in the chat's right panel (`ChatSidePanel`). */
function openWorkInPanel(sessionId: string, title: string) {
  openInChatSidePanel({ kind: 'session', sessionId, title });
}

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
  const asks = useBotAskPlan(projectId, bot.bot_id, chat.workers);
  const { decided, held } = useDecidedAsk(asks, stored.messages);
  const waitingRoots = useMemo(
    () => [...(chat.waiting_thread_root_ids ?? []), ...settling, ...(decided && held ? [decided.rootId] : [])],
    [chat.waiting_thread_root_ids, settling, decided, held],
  );
  // A person's message with no answer yet waits, after a reload too: keep reading until the Agent answers.
  const waiting = useMemo(() => anyThreadWaits(dm.messages, now), [dm.messages, now]);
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
  const queryClient = useQueryClient();
  // The Agent's sidebar row reads the same fact ("Waiting for you") from the Agents list.
  const readAsks = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: qk.project.needsYou(projectId) });
    void queryClient.invalidateQueries({ queryKey: qk.project.botLists(projectId) });
  }, [queryClient, projectId]);
  const live = useBotChatDrafts(projectId, writers, { messages: stored.messages, onPosted: dm.refetch, onAsked: readAsks });
  // The chat and the messages poll apart: a worker that ends after the last message read gets one more read.
  useRefetchWhenDone(runningIds, dm.refetch);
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
    if (!first) void queryClient.invalidateQueries({ queryKey: qk.project.bot(projectId, bot.bot_id) });
  }, [lastAnswerId, queryClient, projectId, bot.bot_id]);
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
      scope: `agent-chat:${bot.bot_id}`,
      workers: chat.workers ?? undefined,
      waitingRoots,
      decided,
      memberCount: chat.member_count,
      canPost: bot.access.use,
      placeholder: t('chat.placeholder', { name: bot.name }),
      agentName: bot.name,
      botId: bot.bot_id,
      readBot: bot,
      intro: (props) => <BotConversationEmpty bot={bot} {...props} />,
      background,
      // My Kortix runs other agents for you: its started line opens that work. Any other agent's line stays text.
      onOpenWork: bot.builtin === true ? openWorkInPanel : undefined,
      history,
      composer: (props) => (
        // The Agent's model sits inside the card, before the voice button.
        <>
          <ReviewSettings suggest waiting={asks.work.length > 0} projectId={projectId} bot={bot} />
        <AgentMessageComposer
          projectId={projectId}
          agentName={bot.bot_id}
          agentFolder={agentFolder}
          modelSwitcher={<BotModelSwitcher projectId={projectId} bot={bot} />}
          {...props}
        />
        </>
      ),
    }),
    [bot, chat.workers, waitingRoots, decided, chat.member_count, t, history, projectId, agentFolder, background, asks.work.length],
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
  const { background, waitingRoots, decided } = source;
  const shown = useMemo<ConversationItem[]>(() => {
    // While the Agent looks for suggestions, what it writes is for the Tasks panel, unless the person wrote since.
    const suggesting = suggestionsAt !== null && now - suggestionsAt < BOT_SUGGESTIONS_WAIT_MS && !dm.messages.some((message) => message.author === 'person' && Date.parse(message.created_at) > suggestionsAt);
    const items = chatTimeline({ messages: dm.messages, workers, waitingRoots, decided, now, background, drafts: suggesting ? [] : live.drafts, adopted: live.adopted });
    const working = (item: ConversationItem) => item.kind === 'working';
    // What asks the person says that the Agent waits: no working line beside it.
    const sentAt = dm.messages.findLast((message) => message.author === 'person')?.created_at ?? null;
    const works = items.filter((item) => item.kind === 'working' && !workWaitsOnAsk(item, asks, sentAt));
    // What works now stays last, under a message that did not send.
    return [...items.filter((item) => !working(item)), ...failures.map((entry) => failedItem(entry, viewerId)), ...works];
  }, [dm.messages, live, workers, now, failures, viewerId, background, waitingRoots, decided, asks, suggestionsAt]);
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
  const unread = useUnreadMarker(posted, loaded, atEnd);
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
  const showMessage = useCallback(
    (messageId: string) => {
      const node = mainRef.current?.querySelector<HTMLElement>(`[data-item-key="${CSS.escape(dmKey(messageId))}"]`);
      if (!node) return undefined;
      ringMessage(node);
      return reveal(node);
    },
    [reveal],
  );

  // The message the next send answers: Reply sets it, the composer's chip clears it, a send takes it along.
  const [replyTo, setReplyTo] = useState<ThreadReplyTarget | null>(null);
  const agentName = source.agentName;
  const startReply = useCallback(
    (item: ConversationItem) => {
      if (item.kind !== 'bot' && item.kind !== 'person') return;
      const id = (item.kind === 'bot' && item.messageId) || (item.key.startsWith('dm:') ? item.key.slice(3) : null);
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
  const groupProps = useMemo(
    () => ({
      enter,
      workHref: '',
      sessionId: '',
      botId: source.botId,
      agentName,
      onReply: canChat ? startReply : undefined,
      senderName,
      onShowMessage: showMessage,
      onOpenWork: source.onOpenWork,
    }),
    [enter, source.botId, agentName, canChat, startReply, senderName, showMessage, source.onOpenWork],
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
    const newest = messages.findLast((message) => message.message_id === linkedThreadId || message.thread_root_id === linkedThreadId);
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
          <BotReviewCard projectId={projectId} items={asks.work} />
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
  const scrollStatus: ScrollToLatestStatus =
    askKind === 'question' ? 'question' : askKind ? 'permission' : access ? 'access' : posted.length !== shown.length || live.drafts.length > 0 ? 'working' : canChat && asks.work.length > 0 ? 'permission' : 'idle';
  return (
    <div ref={mainRef} data-composer-chat="" className={cn('@container/botchat relative flex min-h-0 flex-1 flex-col', loadReveal)}>
      <div
        ref={scrollRef}
        onScroll={onScrollAndSee}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        {empty ? (
          <div className={cn(COLUMN, 'flex flex-col gap-4 pt-24', DOCK_CLEARANCE)}>
            {source.intro({ empty: true, ready: confirmed, onStart: canChat ? start : undefined })}
            {askCards}
          </div>
        ) : (
          <div ref={contentRef} className={cn(COLUMN, 'flex flex-col gap-4 pt-24', DOCK_CLEARANCE)}>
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
                  {row.type === 'group' && row.items[0]?.key === unread.key ? <UnreadLine lineRef={unread.lineRef} /> : null}
                  <RowView row={row} {...groupProps} typing={false} unread={unread} resend={resendIfAllowed} />
                </Fragment>
              ))}
              {askCards}
            </>
          </div>
        )}
      </div>
      <div className="absolute inset-x-0 bottom-0">
        {/* The page colour behind the whole dock, whatever stands in it, then a short fade: no message shows through it. */}
        <div aria-hidden className="from-background pointer-events-none absolute inset-x-0 -top-5 bottom-0 bg-linear-to-t from-[calc(100%-1.25rem)] to-transparent" />
        <div ref={dockRef} className={cn(COLUMN, 'relative pb-4')}>
          <ScrollButton unseen={unseen} far={far} away={away} status={scrollStatus} questionCount={questions} onClick={ask || access ? openAsk : jump} />
          {canChat ? (
            <ReplyComposer replyTo={replyTo} onReplyChange={setReplyTo}>
              {source.composer({ scope: source.scope, placeholder: source.placeholder, disabled: !confirmed, history: promptHistory, onSend })}
            </ReplyComposer>
          ) : (
            <ClosedComposer />
          )}
        </div>
      </div>
    </div>
  );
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
  modelSwitcher,
}: ThreadComposerProps & {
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
  const drivesOn = useFeatureFlag(projectId, 'drives').enabled;
  const viewerId = useUiViewerId();
  const queryClient = useQueryClient();
  const handleSend = useCallback(
    async (text: string, files?: AttachedFile[], mentions?: TrackedMention[], attachments?: AttachmentSubmission) => {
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
      const toUpload = local.filter((file) => !file.drivePath);
      if (toUpload.length > 0 && (!personalFolder || !driveId)) {
        errorToast(t('uploadFailed'));
        throw new Error('drive_unavailable');
      }
      const folder = toUpload.length > 0 ? uploadFolderOf(personalFolder!, new Date()) : '';
      const taken = new Set<string>();
      let drivePaths: string[];
      try {
        drivePaths = await Promise.all(
          local.map(async (file) => {
            if (file.drivePath) return file.drivePath;
            // Two files with one name in one send: number the later one.
            let name = file.file.name || 'file';
            for (let n = 2; taken.has(name); n += 1) name = `${n}-${file.file.name || 'file'}`;
            taken.add(name);
            const path = `${folder}/${name}`;
            await uploadDriveFile(driveId!, path, file.file);
            return path;
          }),
        );
      } catch {
        errorToast(t('uploadFailed'));
        throw new Error('upload_failed');
      }
      const paths = drivePaths.map((path) => boxPathOf(path, folders));
      if (paths.some((path) => path === null)) refuse();
      onSend(appendMentionRefs(text.trim(), mentions), paths.map((path) => ({ path: path! })));
      attachments?.release();
    },
    [agentFolder, drivesOn, onSend, projectId, queryClient, t, viewerId],
  );
  return (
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
      canStop={false}
      onSend={handleSend}
    />
  );
}
