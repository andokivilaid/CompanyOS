import { parseArtifactUrl, type BotChatDraft, type BotChatWorker, type BotMessage, type BotRun } from '@kortix/sdk';

import { markdownToPlainText } from '../spaces/space-timeline';
import { messageArtifactUrls } from './bot-artifacts';
import { dmItem, dmKey, liveKey } from './bot-conversation-dm';
import { messageTime, parseReply, postWords, replyExcerpt, taskTitle, type ConversationItem, type OtherWork } from './bot-conversation-items';

/**
 * A threaded Agent chat (`BotChat.workers` present), drawn from its stored
 * messages only. No session is mounted for it:
 * every message and every post, whatever its thread, in the order they landed,
 * then what works now (`chatTimeline`).
 *
 * A `notice` message is a quiet line, never a bubble. An Agent post names the
 * session that wrote it (`workSessionId`): "View work" opens it. Pure.
 */

/**
 * How long a person's message with no answer yet counts as "working" (ms):
 * it bridges a send and the chat read that lists its worker, a reload, and a
 * worker that waits for capacity. The same window as mobile (`AWAIT_REPLY_MS`).
 */
export const PENDING_WORK_MS = 120_000;

/** The roots whose worker runs now. */
export function runningRoots(workers: readonly BotChatWorker[] | undefined): Set<string> {
  const out = new Set<string>();
  for (const worker of workers ?? []) if (worker.status === 'running' && worker.thread_root_id) out.add(worker.thread_root_id);
  return out;
}

/** One stored message as a row of the threaded chat. */
export function threadedItem(message: BotMessage): ConversationItem {
  if (message.source === 'notice') return { kind: 'notice', key: dmKey(message.message_id), at: messageTime(message.created_at), text: message.text };
  const item = dmItem(message);
  if (item.kind === 'bot' && message.session_id) return { ...item, workSessionId: message.session_id };
  return item;
}

/**
 * Messages as rows, oldest first, where an artifact link draws no second card:
 * the Agent posts a document, then its closing reply links to it again. The
 * link stays in the text. A person's message starts over, so an answer to a
 * new ask shows its artifact, and one a post hands over always shows. Pure.
 */
export function threadedItems(messages: readonly BotMessage[]): ConversationItem[] {
  const shownIn = new Map<string, Set<string>>();
  return messages.map((message) => {
    const item = threadedItem(message);
    const thread = message.thread_root_id ?? message.message_id;
    if (message.author === 'person') shownIn.delete(thread);
    if (item.kind !== 'bot' || !item.artifacts?.length) return item;
    const shown = shownIn.get(thread) ?? new Set<string>();
    shownIn.set(thread, shown);
    const idOf = (url: string) => parseArtifactUrl(url)?.artifactId.toLowerCase() ?? url;
    const handedOver = new Set(messageArtifactUrls({ text: '', artifacts: message.artifacts }).map(idOf));
    const artifacts = item.artifacts.filter((url) => handedOver.has(idOf(url)) || !shown.has(idOf(url)));
    for (const url of artifacts) shown.add(idOf(url));
    return artifacts.length === item.artifacts.length ? item : { ...item, artifacts: artifacts.length > 0 ? artifacts : undefined };
  });
}

/**
 * A thread waits on the Agent: its newest message is a person's, less than
 * `PENDING_WORK_MS` old. Any person's, not only this view's: after a reload,
 * or for another member's send, the thread still reads as working.
 */
export function threadWaits(replies: readonly BotMessage[], root: BotMessage, now: number): boolean {
  const newest = replies[replies.length - 1] ?? root;
  if (newest.author !== 'person' || newest.source === 'notice') return false;
  const at = Date.parse(newest.created_at);
  return Number.isFinite(at) && now - at < PENDING_WORK_MS;
}

/** A run that ended this long ago with no answer posts none: the answer and the run are two reads (ms). */
export const STOPPED_AFTER_MS = 3_000;

/** A run that ends this soon after Stop was pressed ended because of it (ms). */
const STOP_TAKES_MS = 15_000;

/** The session's run ended because this reader pressed Stop on it. Pure. */
export function endedByStop(worker: BotChatWorker, pressed: ReadonlyMap<string, number> | undefined): boolean {
  const at = pressed?.get(worker.session_id);
  if (at === undefined || worker.status === 'running' || !worker.finished_at) return false;
  return Math.abs(Date.parse(worker.finished_at) - at) < STOP_TAKES_MS;
}

/**
 * The threads whose newest run ended after their last ask, with no answer:
 * the person pressed Stop, or the work ended by itself. They wait for nothing.
 * `pressed`: the sessions this reader stopped, and when. No answer follows
 * those, so they read as stopped at once. Pure.
 */
export function stoppedRoots(messages: readonly BotMessage[], workers: readonly BotChatWorker[] | undefined, now: number, pressed?: ReadonlyMap<string, number>): Set<string> {
  const newest = new Map<string, BotChatWorker>();
  for (const worker of workers ?? []) if (!newest.has(worker.thread_root_id) || worker.status === 'running') newest.set(worker.thread_root_id, worker);
  const out = new Set<string>();
  for (const [root, worker] of newest) {
    const ended = worker.status === 'running' || !worker.finished_at ? Number.NaN : Date.parse(worker.finished_at);
    if (Number.isNaN(ended) || (now - ended < STOPPED_AFTER_MS && !endedByStop(worker, pressed))) continue;
    const last = messages.findLast((message) => (message.thread_root_id ?? message.message_id) === root);
    if (last?.author === 'person' && last.source !== 'notice' && Date.parse(last.created_at) < ended) out.add(root);
  }
  return out;
}

/** Some thread of `messages` waits on the Agent (`threadWaits`): the chat keeps reading until it answers. */
export function anyThreadWaits(messages: readonly BotMessage[], now: number, workers?: readonly BotChatWorker[], pressed?: ReadonlyMap<string, number>): boolean {
  const replies = repliesByRoot(messages);
  const stopped = stoppedRoots(messages, workers, now, pressed);
  for (const message of messages) {
    if (message.thread_root_id || stopped.has(message.message_id)) continue;
    if (threadWaits(replies.get(message.message_id) ?? [], message, now)) return true;
  }
  return false;
}

/**
 * `messages` with the sends still on their way: each draws at once, and stays
 * while a read that started before the server stored it answers without it.
 * A stored message wins over its own copy (the same `message_id`). Pure.
 */
export function withSending(messages: BotMessage[], sending: readonly BotMessage[]): BotMessage[] {
  const held = new Set(messages.map((message) => message.message_id));
  const missing = sending.filter((message) => !held.has(message.message_id));
  if (missing.length === 0) return messages;
  const newest = messages.reduce((max, message) => Math.max(max, message.seq), 0);
  // A send has no place yet (`seq` 0): after everything the chat holds.
  return [...messages, ...missing.map((message, index) => (message.seq > 0 ? message : { ...message, seq: newest + 1 + index }))].sort((a, b) => a.seq - b.seq);
}

/** A worker that goes on this long after its answer gets the "Working on" line; most end their turn sooner (ms). */
export const WORK_LINE_AFTER_MS = 5_000;

/** A thread with no worker this long after its last ask says its start takes longer than usual; a shorter wait is a normal start (ms). */
export const START_GRACE_MS = 15_000;

/** An ask that the person answered: its thread, and the `seq` of the Agent's newest message at that moment. */
export interface DecidedAsk {
  rootId: string;
  seq: number;
}

export interface ChatTimelineInput {
  /** The chat's stored messages read so far (every thread), oldest first (`useBotMessages`). */
  messages: readonly BotMessage[];
  /** `BotChat.workers`. */
  workers?: readonly BotChatWorker[];
  /** `BotChat.waiting_thread_root_ids`: the threads with no worker yet, the first in line first. */
  waitingRoots?: readonly string[];
  /** A decision the person just made on an ask of a thread, and the newest Agent message then: until a newer one, they wait for its words. */
  decided?: DecidedAsk | null;
  /** Now (ms): `PENDING_WORK_MS` is measured against it. */
  now: number;
  /** Sessions the Agent started that run now (its `child` runs), newest first. */
  background?: readonly Pick<BotRun, 'run_id' | 'title' | 'session_id' | 'created_at' | 'steps'>[];
  /** The posts the Agent writes now, not stored yet (`useBotChatDrafts`). */
  drafts?: readonly BotChatDraft[];
  /** Stored message id → the draft whose place it took. */
  adopted?: ReadonlyMap<string, string>;
  /** The sessions this reader stopped, and when (`stoppedRoots`). */
  pressed?: ReadonlyMap<string, number>;
}

/** The sessions read live at most: each is one open connection. */
const LIVE_SESSIONS_MAX = 2;

/**
 * The sessions whose posts are read while they are written: while a message
 * waits for a session (`waiting`), the newest one, because a message sent in
 * a row goes to it, then the ones that run. Pure.
 */
export function liveSessions(workers: readonly BotChatWorker[], waiting: boolean): string[] {
  const newest = [...workers].sort((a, b) => b.created_at.localeCompare(a.created_at));
  const running = newest.filter((worker) => worker.status === 'running');
  return [...new Set([...(waiting ? newest.slice(0, 1) : []), ...running].map((worker) => worker.session_id).filter(Boolean))].slice(0, LIVE_SESSIONS_MAX);
}

/** A draft as the message it becomes: after everything the chat holds, in the thread its session works on. */
function draftMessage(draft: BotChatDraft, seq: number, workers: readonly BotChatWorker[]): BotMessage {
  const own = workers.filter((worker) => worker.session_id === draft.sessionId);
  return {
    message_id: liveKey(draft.draftId),
    chat_id: '',
    seq,
    author: 'agent',
    user_id: null,
    session_id: draft.sessionId,
    run_id: null,
    task_id: null,
    thread_root_id: (own.find((worker) => worker.status === 'running') ?? own[0])?.thread_root_id ?? null,
    text: draft.text,
    files: [],
    source: 'cli',
    created_at: draft.startedAt,
  };
}

/** The replies of each thread in `messages`, by root id, oldest first. */
export function repliesByRoot(messages: readonly BotMessage[]): Map<string, BotMessage[]> {
  const out = new Map<string, BotMessage[]>();
  for (const message of messages) {
    const root = message.thread_root_id;
    if (!root) continue;
    const list = out.get(root);
    if (list) list.push(message);
    else out.set(root, [message]);
  }
  return out;
}

/** How much of a message its preview over a reply holds (characters): it shows three lines. */
const ABOUT_MAX = 240;

/** A message in one plain line, to name what a post answers. */
function aboutText(message: BotMessage): string {
  return replyExcerpt(markdownToPlainText(postWords(parseReply(message.text).text)).replace(/\s+/g, ' '), ABOUT_MAX);
}

/**
 * The 1:1 chat as one conversation: every message and every Agent post in the
 * order they landed, whatever thread each belongs to.
 *
 *   quote     a message that does not follow what it answers names it
 *             (`answers`). An Agent post: when another question was asked
 *             after the one it answers, or it stands under the answer to
 *             another one, and it is that question's first post; a later
 *             post of the same work speaks for itself. A person's
 *             reply in a thread: when the message above is of another thread.
 *   notice    a thread's notice (it could not start, it stopped) shows while
 *             it is the thread's last word; an answer after it replaces it.
 *   working   last, ONE row however many things work: the running thread written to last that
 *             has no answer yet, else the thread that waits, else the newest
 *             session the Agent started that still runs (`background`), by
 *             its title, with its plan (`steps`), else a running thread that
 *             answered `WORK_LINE_AFTER_MS` ago (`answered`), by its ask. The other sessions the Agent started ride
 *             on it (`others`). A thread with no worker `START_GRACE_MS` after
 *             its last ask is `slowStart`. How many things work is the page
 *             header's count, not this row's.
 *   draft     a post being written stands where it will land, as the message
 *             it becomes. That message keeps its key (`adopted`): the row
 *             stays, only its text settles. A link in a draft may be half
 *             written, so its cards wait for the message.
 *
 * Pure.
 */
export function chatTimeline({ messages: all, workers, waitingRoots = [], decided = null, now, background = [], drafts = [], adopted, pressed }: ChatTimelineInput): ConversationItem[] {
  // What the Agent says about its suggestions shows in the Tasks panel, beside them.
  const stored = all.filter((message) => message.origin?.kind !== 'suggestions');
  const newestSeq = drafts.length > 0 ? stored.reduce((max, message) => Math.max(max, message.seq), 0) : 0;
  const messages = drafts.length > 0 ? [...stored, ...drafts.map((draft, index) => draftMessage(draft, newestSeq + 1 + index, workers ?? []))] : stored;
  const running = runningRoots(workers);
  const replies = repliesByRoot(messages);
  // The session of each thread, the newest run of it: a person's message opens the work it started.
  const sessionOf = new Map<string, string>();
  for (const worker of workers ?? []) if (worker.thread_root_id && worker.session_id && !sessionOf.has(worker.thread_root_id)) sessionOf.set(worker.thread_root_id, worker.session_id);
  const threadOf = (message: BotMessage) => message.thread_root_id ?? message.message_id;
  const out: ConversationItem[] = [];
  /** The newest message of each thread so far, and the newest person message: what the next one is read against. */
  const newestOf = new Map<string, BotMessage>();
  let newestAsk: BotMessage | null = null;
  let above: BotMessage | null = null;
  const items = threadedItems(messages);
  for (const [index, message] of messages.entries()) {
    const thread = threadOf(message);
    const read = placed(items[index]!, message, index >= stored.length, adopted);
    const session = read.kind === 'person' ? sessionOf.get(thread) : undefined;
    const item = session && read.kind === 'person' ? { ...read, workSessionId: session } : read;
    if (item.kind === 'notice') {
      if (!message.thread_root_id) out.push(item);
      else if (!running.has(thread) && replies.get(thread)?.at(-1) === message) out.push({ ...item, failure: true });
      continue;
    }
    const before = newestOf.get(thread);
    const apart =
      message.author === 'agent'
        ? before?.author === 'person' && (before !== newestAsk || above !== before)
        : // A reply that quotes its message says so itself.
          before !== undefined && above !== null && threadOf(above) !== thread && !parseReply(message.text).quote;
    const about = apart && before ? aboutText(before) : '';
    out.push(about && (item.kind === 'person' || item.kind === 'bot') ? { ...item, answers: { rootId: thread, messageId: before!.message_id, text: about } } : item);
    newestOf.set(thread, message);
    if (message.author === 'person') newestAsk = message;
    above = message;
  }

  const lastWritten = (threads: Iterable<string>) =>
    [...threads].reduce<string | null>((best, id) => (best === null || (newestOf.get(id)?.seq ?? -1) > (newestOf.get(best)?.seq ?? -1) ? id : best), null);
  const rootsById = new Map(messages.filter((message) => !message.thread_root_id).map((root) => [root.message_id, root]));
  // The server's line, then what it has not listed yet: a message just sent, or a reply a worker is about to take.
  // That line can be one read old: a thread whose last word is an answer or a notice waits for nothing.
  const owesWords = (id: string) => decided?.rootId === id && !messages.some((message) => message.author === 'agent' && threadOf(message) === id && message.seq > decided.seq);
  const answeredLast = (id: string) => {
    if (owesWords(id)) return false;
    const last = replies.get(id)?.at(-1) ?? rootsById.get(id);
    return last !== undefined && (last.author !== 'person' || last.source === 'notice');
  };
  const waiting = new Set(waitingRoots.filter((id) => !running.has(id) && !answeredLast(id)));
  const stopped = stoppedRoots(messages, workers, now, pressed);
  for (const [id, root] of rootsById) if (!running.has(id) && !stopped.has(id) && threadWaits(replies.get(id) ?? [], root, now)) waiting.add(id);
  // The newest message's time: work that goes on is no quiet gap, so it starts no time line of its own.
  const at = out.at(-1)?.at ?? new Date(now).toISOString();
  // An answered thread shows no typing dots: its worker may still finish something, but nobody waits for a first word.
  const answered = new Set([...running].filter((id) => newestOf.get(id)?.author === 'agent' && !owesWords(id)));
  const rootId = lastWritten([...running].filter((id) => !answered.has(id))) ?? lastWritten(waiting);
  const started = rootId === null ? background[0] : undefined;
  const askOf = (id: string) => messages.findLast((message) => threadOf(message) === id && message.author === 'person');
  const others = (started ? background.slice(1) : background).map(
    (run): OtherWork => ({ runId: run.run_id, title: taskTitle(run.title), sessionId: run.session_id, since: run.created_at, steps: run.steps ?? [] }),
  );
  if (rootId === null && !started) {
    const written = new Set(messages.slice(stored.length).map(threadOf));
    const goesOn = lastWritten([...answered].filter((id) => !written.has(id) && now - Date.parse(newestOf.get(id)!.created_at) >= WORK_LINE_AFTER_MS));
    const ask = goesOn === null ? undefined : askOf(goesOn);
    const about = ask ? aboutText(ask) : '';
    const goesOnWorker = goesOn === null ? undefined : runningWorker(workers, goesOn);
    const session = goesOnWorker?.session_id ?? null;
    // An ask on an older page has no words to name the work by: no line.
    if (goesOn === null || !about) {
      // The chat's last word is an ask whose work ended with no answer: say so, or the chat looks stuck.
      const last = messages.at(-1);
      if (last && stopped.has(threadOf(last))) out.push({ kind: 'notice', key: `stopped:${last.message_id}`, at: out.at(-1)?.at ?? last.created_at, text: '', stopped: true });
      return out;
    }
    out.push({ kind: 'working', key: 'working', at: out.at(-1)?.at ?? new Date(now).toISOString(), rootId: goesOn, sessionId: session, about, answered: true, ...(session ? { workSessionId: session } : {}), since: ask!.created_at, ...(goesOnWorker?.steps?.length ? { steps: goesOnWorker.steps } : {}) });
    return out;
  }
  // One key for the row: it stays in place when what it shows changes.
  const worker = rootId === null ? undefined : runningWorker(workers, rootId);
  const starting = rootId !== null && (!worker || worker.starting);
  const since = started?.created_at ?? (rootId === null ? undefined : askOf(rootId)?.created_at);
  const steps = (started ? started.steps : worker?.steps) ?? [];
  const row = {
    kind: 'working' as const,
    key: 'working',
    at,
    rootId,
    sessionId: worker?.session_id ?? null,
    ...(starting ? { starting: true as const } : {}),
    ...(since ? { since } : {}),
    ...(steps.length > 0 ? { steps } : {}),
    ...(others.length > 0 ? { others } : {}),
  };
  if (started) {
    out.push({ ...row, about: taskTitle(started.title), workSessionId: started.session_id });
  } else if (rootId !== null && startIsSlow(rootId, { replies, root: rootsById.get(rootId), workers, now })) out.push({ ...row, slowStart: true });
  else out.push(row);
  return out;
}

/** A row under the key it is drawn with: a draft's own, or the one its stored message took over. */
function placed(item: ConversationItem, message: BotMessage, writing: boolean, adopted: ReadonlyMap<string, string> | undefined): ConversationItem {
  if (item.kind !== 'bot') return item;
  if (writing) return { ...item, key: message.message_id, streaming: true, artifacts: undefined };
  const draft = adopted?.get(message.message_id);
  return draft === undefined ? item : { ...item, key: liveKey(draft), messageId: message.message_id };
}

/**
 * A start takes seconds: a thread whose start takes longer says so. True when
 * the thread has no worker (no `workers` row of any state) `START_GRACE_MS`
 * after its last ask. A worker that ran before and resumes is no slow start.
 */
function startIsSlow(
  rootId: string,
  { replies, root, workers, now }: { replies: Map<string, BotMessage[]>; root: BotMessage | undefined; workers: readonly BotChatWorker[] | undefined; now: number },
): boolean {
  if ((workers ?? []).some((worker) => worker.thread_root_id === rootId)) return false;
  const asked = Date.parse((replies.get(rootId)?.findLast((reply) => reply.author === 'person') ?? root)?.created_at ?? '');
  return Number.isFinite(asked) && now - asked > START_GRACE_MS;
}

/** The running worker of a thread; undefined while the chat lists none. */
function runningWorker(workers: readonly BotChatWorker[] | undefined, rootId: string): BotChatWorker | undefined {
  return (workers ?? []).find((worker) => worker.thread_root_id === rootId && worker.status === 'running');
}
