/**
 * A Bot chat is a stored DM (`listBotMessages`) beside the sessions that do
 * the work: in a chat with threads, one worker session per thread
 * (`BotChat.workers`); before threads, the chat's one session. While the chat session runs a turn, the reply it writes lives only
 * in that session's log. The Bot answers with a post (`kortix board post`,
 * `source: 'cli'`); a turn that posted nothing gets its last text as one
 * message (`source: 'auto'`). A host that shows only posts reads `activity`
 * here, not `text`.
 *
 * `botLiveReply` is the bridge a host draws between the two: the reply the
 * turn writes now (or wrote, until its post lands), what the turn does, and
 * the stored message that carries the reply once one does. `botThreadLiveReplies`
 * draws it once per thread, from the chat's workers. Pure, framework-free.
 */
import { sessionLogMessageDelivery } from '../session-log/prompts-view';
import { sessionLogActivityText } from '../session-log/turns/blocks';
import type { SessionLogBlock, SessionLogMessage } from '../session-log/types';
import type { BotChat, BotMessage } from '../rest/projects-client/bots';

/** The live reply of a Bot chat session's turn. */
export interface BotLiveReply {
  /** The assistant message the reply text comes from; null while the turn has written no text. */
  messageId: string | null;
  /** The reply: every text block of that message, one per line, as the turn-end post carries it. `''` while none. */
  text: string;
  /** The text is still being written. */
  streaming: boolean;
  /** When the reply was written: its message's `completed_at`, else its `created_at`. `''` without text. */
  at: string;
  /** What the busy turn does now ("Reading files..."); `''` while it writes its reply, before its first step, and once idle. */
  activity: string;
  /** What that step works on: a file's name, the words of a search, a web page's site. Absent: the step names nothing a person can picture. */
  activityTarget?: string;
  /** The stored message that carries the reply now; null until one does. A host shows that message, not this reply. */
  postedAs: string | null;
  /**
   * The previous turn's reply while no stored message carries it: a turn that
   * ended with no post (or whose post has not landed) when the next prompt
   * started. A host draws it as an unstored row until an agent post of the
   * chat session written after it lands. Absent otherwise.
   */
  earlier?: BotLiveReply;
}

/**
 * Two clocks meet here: a log message's time is the box's, a stored message's
 * the API's. A post this close before the turn still counts as the turn's.
 */
const CLOCK_SLACK_MS = 2_000;

/** A message the runtime has not received yet: a prompt that waits in the inbox. */
function waiting(message: SessionLogMessage): boolean {
  const delivery = sessionLogMessageDelivery(message)?.delivery;
  return delivery === 'queued' || delivery === 'delivering';
}

/** A message's visible text: its non-synthetic text blocks, one per line (the API's turn answer, `session-last-answer.ts`). */
function replyText(message: SessionLogMessage): string {
  return message.blocks
    .flatMap((block) => (block.type === 'text' && !block.synthetic && block.text ? [block.text] : []))
    .join('\n')
    .trim();
}

/** Text as the platform compares two posts: trimmed, every whitespace run one space. */
const sameText = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

/** The index of the newest item that matches; -1 when none. (`findLastIndex` needs lib es2023, which not every host program loads.) */
function lastIndexOf<T>(items: readonly T[], match: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i -= 1) if (match(items[i]!)) return i;
  return -1;
}

const time = (iso: string | null | undefined) => {
  const ms = Date.parse(iso ?? '');
  return Number.isFinite(ms) ? ms : null;
};

/**
 * The live reply of the chat session `sessionId`, from its root thread
 * `thread` (oldest first; a host may pass the thread with its inbox prompts
 * joined: a prompt the runtime has not received starts no turn) and the DM
 * `messages` the host holds. The turn is the messages after the newest
 * prompt; the reply is its newest assistant message with text. `postedAs`
 * names a post of the chat session that carries it: one with the same text
 * (whitespace collapsed) since the turn's prompt, or, once the turn is idle,
 * the turn-end post written after the reply started. `earlier` holds the
 * previous turn's reply while no stored message carries it. Null when there
 * is nothing to draw: an idle turn with no text and no `earlier`, or an empty
 * idle thread.
 */
export function botLiveReply(
  messages: readonly BotMessage[],
  thread: readonly SessionLogMessage[],
  options: { sessionId: string; busy: boolean },
): BotLiveReply | null {
  const turn = thread.filter((m) => m.kind === 'turn' && (m.role === 'user' || m.role === 'assistant') && !waiting(m));
  const lastPrompt = lastIndexOf(turn, (m) => m.role === 'user');
  const prompt = lastPrompt >= 0 ? turn[lastPrompt] : undefined;
  const answers = turn.slice(lastPrompt + 1).filter((m) => m.role === 'assistant' && !m.hidden_reason);
  const reply = answers[lastIndexOf(answers, (m) => replyText(m) !== '')];
  const text = reply ? replyText(reply) : '';
  const earlier = lastPrompt > 0 ? earlierReply(messages, turn.slice(0, lastPrompt), options.sessionId) : null;
  if (!options.busy && !text && !earlier) return null;

  const blocks = answers.flatMap((m) => m.blocks);
  const writing = blocks.at(-1)?.type === 'text';
  const activity = options.busy && blocks.length > 0 && !writing ? sessionLogActivityText({ blocks }) : '';

  const target = activity ? activityTargetOf(blocks) : null;
  const postedAs = reply ? postOf(messages, options.sessionId, reply, text, prompt, (m) => !options.busy && m.source === 'auto') : null;

  return {
    messageId: reply?.message_id ?? null,
    text,
    streaming: options.busy && reply?.status === 'streaming',
    at: reply ? (reply.completed_at || reply.created_at) : '',
    activity,
    ...(target ? { activityTarget: target } : {}),
    postedAs,
    ...(earlier ? { earlier } : {}),
  };
}

/** The longest target named beside a step (characters): one line. */
const TARGET_MAX = 60;

const firstString = (input: Record<string, unknown>, keys: readonly string[]): string | null => {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value.replace(/\s+/g, ' ').trim();
  }
  return null;
};

/**
 * What the newest tool call works on, in words a person knows: the name of a
 * file, the words of a search, the site of a web page. Null for any other
 * tool: a shell command can hold a secret and says nothing to a reader.
 */
function activityTargetOf(blocks: readonly SessionLogBlock[]): string | null {
  const last = blocks[blocks.length - 1];
  if (last?.type !== 'tool_call' || !last.input || typeof last.input !== 'object') return null;
  const input = last.input as Record<string, unknown>;
  const name = last.name.toLowerCase().replace(/-/g, '_');
  const cut = (text: string | null) => (text ? text.slice(0, TARGET_MAX) : null);
  if (['read', 'edit', 'write', 'morph_edit'].includes(name)) return cut(firstString(input, ['path', 'filePath', 'file_path', 'target_file'])?.split('/').filter(Boolean).pop() ?? null);
  if (['websearch', 'web_search', 'image_search'].includes(name)) return cut(firstString(input, ['query', 'q']));
  if (['webfetch', 'web_fetch', 'scrape_webpage'].includes(name)) return cut(/^https?:\/\/(?:www\.)?([^/:?#@\s]+)(?=[/:?#]|$)/i.exec(firstString(input, ['url', 'urls']) ?? '')?.[1] ?? null);
  return null;
}

/**
 * The stored post of the chat session that carries `reply`: one with the
 * same text since the turn's prompt, or one written after the reply started
 * that `after` accepts. Null while none does.
 */
function postOf(
  messages: readonly BotMessage[],
  sessionId: string,
  reply: SessionLogMessage,
  text: string,
  prompt: SessionLogMessage | undefined,
  after: (message: BotMessage) => boolean,
): string | null {
  const since = (time(prompt?.created_at) ?? -Infinity) - CLOCK_SLACK_MS;
  const started = (time(reply.created_at) ?? -Infinity) - CLOCK_SLACK_MS;
  const post = messages[lastIndexOf(messages, (m) => {
    if (m.author !== 'agent' || m.session_id !== sessionId) return false;
    const at = time(m.created_at) ?? -Infinity;
    if (sameText(m.text, text) && at >= since) return true;
    return at >= started && after(m);
  })];
  return post?.message_id ?? null;
}

/**
 * The reply of the turn before the newest prompt (`before`: the turn
 * messages up to that prompt), while no stored message carries it: no post
 * with its text since its prompt, and no agent post of the chat session
 * written after it. Null otherwise.
 */
function earlierReply(messages: readonly BotMessage[], before: readonly SessionLogMessage[], sessionId: string): BotLiveReply | null {
  const promptAt = lastIndexOf(before, (m) => m.role === 'user');
  const answers = before.slice(promptAt + 1).filter((m) => m.role === 'assistant' && !m.hidden_reason);
  const reply = answers[lastIndexOf(answers, (m) => replyText(m) !== '')];
  if (!reply) return null;
  const text = replyText(reply);
  if (postOf(messages, sessionId, reply, text, promptAt >= 0 ? before[promptAt] : undefined, () => true)) return null;
  return { messageId: reply.message_id, text, streaming: false, at: reply.completed_at || reply.created_at, activity: '', postedAs: null };
}

/** The live reply of one thread of a Bot chat (`botThreadLiveReplies`). */
export interface BotThreadLiveReply extends BotLiveReply {
  /** The thread: the `message_id` of its root. Null for the chat session of a chat without threads. */
  threadRootId: string | null;
  /** The session that writes the reply: the thread's worker, or the chat session. */
  sessionId: string;
}

/**
 * The live reply of every thread of a Bot chat that works now, in the order
 * of `chat.workers` (running first). `threadOf(sessionId)`: the root thread of
 * a session's log the host holds (oldest first), or nothing while it holds
 * none.
 *
 * - A `running` worker always counts, busy unless `options.busy` says
 *   otherwise: before its log arrives it is a working thread with no text.
 * - A `done` or `failed` worker counts only while the host holds its log, and
 *   idle: its reply stays until the post that carries it lands (`postedAs`).
 * - Without `workers` (a server from before threads) the chat's `session_id`
 *   is the one session, with no thread, idle unless `options.busy` says so:
 *   the same reply `botLiveReply` gives.
 *
 * A thread with nothing to draw (`botLiveReply` null) is left out. Pure.
 */
export function botThreadLiveReplies(
  chat: Pick<BotChat, 'session_id' | 'workers'> | null | undefined,
  messages: readonly BotMessage[],
  threadOf: (sessionId: string) => readonly SessionLogMessage[] | null | undefined,
  options?: { busy?: (sessionId: string) => boolean },
): BotThreadLiveReply[] {
  if (!chat) return [];
  const sessions: { sessionId: string; threadRootId: string | null; busy: boolean }[] = [];
  if (chat.workers) {
    for (const worker of chat.workers) {
      const running = worker.status === 'running';
      if (!running && !threadOf(worker.session_id)) continue;
      sessions.push({ sessionId: worker.session_id, threadRootId: worker.thread_root_id, busy: options?.busy?.(worker.session_id) ?? running });
    }
  } else if (chat.session_id) {
    sessions.push({ sessionId: chat.session_id, threadRootId: null, busy: options?.busy?.(chat.session_id) ?? false });
  }
  const replies: BotThreadLiveReply[] = [];
  for (const { sessionId, threadRootId, busy } of sessions) {
    const reply = botLiveReply(messages, threadOf(sessionId) ?? [], { sessionId, busy });
    if (reply) replies.push({ threadRootId, sessionId, ...reply });
  }
  return replies;
}

/**
 * A mark of a chat session's root thread that changes when the DM may hold
 * something new: a prompt landed, a tool call finished (a `kortix chat
 * post`), or the newest assistant message changed or settled. A streamed
 * word leaves it alone. Pure.
 */
export function botChatRefreshMark(thread: readonly SessionLogMessage[]): string {
  let prompts = 0;
  let finished = 0;
  let last: SessionLogMessage | undefined;
  for (const message of thread) {
    if (message.role === 'user' && message.kind === 'turn') prompts += 1;
    if (message.role === 'assistant') last = message;
    for (const block of message.blocks) if (block.type === 'tool_call' && (block.status === 'complete' || block.status === 'error')) finished += 1;
  }
  return `${prompts}:${finished}:${last?.message_id ?? ''}:${last?.status ?? ''}`;
}
