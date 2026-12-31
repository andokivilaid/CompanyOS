/**
 * The pure rules behind an Agent chat (`AgentChatPage`, flag `kortix_bot`).
 * The chat is the stored messages (`useBotMessages`); each thread has its own
 * worker session on the server (`BotChat.workers`). A top-level message is a
 * thread root; a reply names its root in `thread_root_id`. A worker's open
 * question or permission (`SessionAsk`) shows as a card at the end of its
 * thread. No React, no I/O: `agent-chat.test.ts` reads them directly.
 */

import {
  ApiError,
  type BotChat,
  type BotMessage,
  type BotMessageSendInput,
  type BotRun,
  type PermissionRequest,
  type QuestionRequest,
  type SessionAsk,
} from '@kortix/sdk';
import { stripReferenceBlocks } from '@kortix/shared';

/** The tab-store page an Agent chat opens as: `page:agent:<botId>`. */
const PAGE_PREFIX = 'page:agent:';

export function agentChatPageId(botId: string): `page:agent:${string}` {
  return `page:agent:${botId}`;
}

/** The Agent whose chat `pageId` opens; null for every other page. */
export function agentChatBotId(pageId: string | null | undefined): string | null {
  if (!pageId?.startsWith(PAGE_PREFIX)) return null;
  return pageId.slice(PAGE_PREFIX.length) || null;
}

/**
 * The chat has threads (`workers` present): it renders as stored messages and
 * sends with `useSendBotMessage`. Without `workers` (an older server) its
 * `session_id` is the chat session, opened as an ordinary thread.
 */
export function chatHasThreads(chat: Pick<BotChat, 'workers'>): boolean {
  return Array.isArray(chat.workers);
}

/** One thread: its root message (null while that page is not loaded) and its replies, oldest first. */
export interface AgentChatThread {
  rootId: string;
  root: BotMessage | null;
  replies: BotMessage[];
}

const rootOf = (message: BotMessage) => message.thread_root_id || message.message_id;

/** The threads of `messages` (oldest first), in the order their first loaded message came. */
export function agentChatThreads(messages: readonly BotMessage[]): AgentChatThread[] {
  const byRoot = new Map<string, AgentChatThread>();
  for (const message of [...messages].sort((a, b) => a.seq - b.seq)) {
    // What the agent says about its task suggestions belongs to the list of them, not to the chat.
    if (message.origin?.kind === 'suggestions') continue;
    const rootId = rootOf(message);
    let thread = byRoot.get(rootId);
    if (!thread) byRoot.set(rootId, (thread = { rootId, root: null, replies: [] }));
    if (message.message_id === rootId) thread.root = message;
    else thread.replies.push(message);
  }
  return [...byRoot.values()];
}

/**
 * Build the send payload for a Bot chat message.
 * A reply targets its thread root; a plain message sets `continue_thread: true`
 * so the server continues the chat's last thread instead of spawning a new
 * worker per message (avoiding `429 bot_thread_limit`).
 */
export function botMessageDraft(
  text: string,
  replyRootId?: string | null
): Omit<BotMessageSendInput, 'message_id'> {
  return replyRootId ? { text, thread_root_id: replyRootId } : { text, continue_thread: true };
}

/** A person's message with no reply after it counts as answered-soon this long (ms): "Working…" until a worker shows. */
export const AWAIT_REPLY_MS = 2 * 60_000;

/**
 * The threads an Agent works on now:
 * - every running worker's thread (`chat.workers`),
 * - every queued thread waiting for a worker (`chat.waiting_thread_root_ids`),
 * - every thread whose worker or child run is still `running` (`runs`, from `useBotRuns`),
 *   so "Working…" persists past `AWAIT_REPLY_MS` on long runs, and
 * - every thread whose newest message is the person's, sent less than
 *   `AWAIT_REPLY_MS` ago (the worker starts after the send answers).
 */
export function workingThreadIds(
  chat: Pick<BotChat, 'workers' | 'waiting_thread_root_ids'> | undefined,
  threads: readonly AgentChatThread[],
  now: number,
  runs?: readonly Pick<BotRun, 'run_id' | 'session_id' | 'parent_session_id' | 'status'>[]
): Set<string> {
  const ids = new Set<string>();
  const rootByRunId = new Map<string, string>();
  const rootBySessionId = new Map<string, string>();
  for (const worker of chat?.workers ?? []) {
    if (worker.run_id && worker.thread_root_id) rootByRunId.set(worker.run_id, worker.thread_root_id);
    if (worker.session_id && worker.thread_root_id) rootBySessionId.set(worker.session_id, worker.thread_root_id);
    if (worker.status === 'running') ids.add(worker.thread_root_id);
  }
  for (const rootId of chat?.waiting_thread_root_ids ?? []) {
    if (rootId) ids.add(rootId);
  }
  for (const thread of threads) {
    if (thread.root?.run_id && !rootByRunId.has(thread.root.run_id)) rootByRunId.set(thread.root.run_id, thread.rootId);
    if (thread.root?.session_id && !rootBySessionId.has(thread.root.session_id)) {
      rootBySessionId.set(thread.root.session_id, thread.rootId);
    }
    for (const reply of thread.replies) {
      if (reply.run_id && !rootByRunId.has(reply.run_id)) rootByRunId.set(reply.run_id, thread.rootId);
      if (reply.session_id && !rootBySessionId.has(reply.session_id)) rootBySessionId.set(reply.session_id, thread.rootId);
    }
    const last = thread.replies.at(-1) ?? thread.root;
    if (!last || last.author !== 'person') continue;
    const at = Date.parse(last.created_at);
    if (Number.isFinite(at) && now - at < AWAIT_REPLY_MS) ids.add(thread.rootId);
  }
  for (const run of runs ?? []) {
    if (run.status !== 'running') continue;
    const rootId =
      rootByRunId.get(run.run_id) ??
      rootBySessionId.get(run.session_id) ??
      (run.parent_session_id ? rootBySessionId.get(run.parent_session_id) : undefined);
    if (rootId) ids.add(rootId);
  }
  return ids;
}

/**
 * The `working` threads no model works on yet: no worker runs there, or its
 * computer still boots (`BotChatWorker.starting`). Their line says "Starting…"
 * and holds still (web `chatTimeline`, KRTX-6061).
 */
export function startingThreadIds(chat: Pick<BotChat, 'workers'> | undefined, working: ReadonlySet<string>): Set<string> {
  const runs = new Set(
    (chat?.workers ?? []).filter((worker) => worker.status === 'running' && !worker.starting).map((worker) => worker.thread_root_id)
  );
  return new Set([...working].filter((rootId) => !runs.has(rootId)));
}

/** A thread shows its newest this many replies while folded. */
export const FOLDED_REPLIES = 3;
/** A thread folds when it holds more replies than this. */
const FOLD_ABOVE = 4;

export type AgentChatRow =
  | { kind: 'message'; key: string; message: BotMessage; threadId: string; first: boolean }
  | { kind: 'earlier'; key: string; threadId: string; count: number }
  /** The thread worker's oldest open question or permission, answered in place. */
  | { kind: 'ask'; key: string; threadId: string; ask: SessionAsk }
  | {
      kind: 'footer';
      key: string;
      threadId: string;
      replyCount: number;
      working: boolean;
      /** `working`, and no model works yet (`startingThreadIds`). */
      starting: boolean;
      /** The thread's worker session ("View work"); null when the thread has none yet. */
      workSessionId: string | null;
    };

/**
 * The chat as rows, oldest first: per thread its root, a "Show N earlier
 * replies" row while it is folded (`expanded` does not hold it), the replies
 * shown, the oldest open ask of the thread's worker (`asks`, from
 * `threadAsks`), then a footer with the reply count, "Starting…" or "Working…", and Reply. A
 * notice with no replies (a system line) gets no footer.
 */
export function agentChatRows(
  threads: readonly AgentChatThread[],
  expanded: ReadonlySet<string>,
  working: ReadonlySet<string>,
  workSessions: ReadonlyMap<string, string> = new Map(),
  asks: ReadonlyMap<string, readonly SessionAsk[]> = new Map(),
  starting: ReadonlySet<string> = new Set()
): AgentChatRow[] {
  const rows: AgentChatRow[] = [];
  for (const thread of threads) {
    const { rootId, root, replies } = thread;
    const folded = replies.length > FOLD_ABOVE && !expanded.has(rootId);
    const shown = folded ? replies.slice(-FOLDED_REPLIES) : replies;
    let first = true;
    const push = (message: BotMessage) => {
      rows.push({ kind: 'message', key: message.message_id, message, threadId: rootId, first });
      first = false;
    };
    if (root) push(root);
    if (folded) {
      rows.push({ kind: 'earlier', key: `earlier:${rootId}`, threadId: rootId, count: replies.length - shown.length });
      first = false;
    }
    shown.forEach(push);
    const ask = asks.get(rootId)?.[0];
    if (ask) rows.push({ kind: 'ask', key: `ask:${rootId}`, threadId: rootId, ask });
    if (root?.source === 'notice' && replies.length === 0) continue;
    rows.push({
      kind: 'footer',
      key: `footer:${rootId}`,
      threadId: rootId,
      replyCount: replies.length,
      working: working.has(rootId),
      starting: starting.has(rootId),
      workSessionId: workSessions.get(rootId) ?? null,
    });
  }
  return rows;
}

/**
 * Each thread's worker session, for "View work": the chat's worker for that
 * thread (`workers` lists the running ones first), else the session the
 * thread's newest Agent reply came from.
 */
export function threadWorkSessions(
  chat: Pick<BotChat, 'workers'> | undefined,
  threads: readonly AgentChatThread[]
): Map<string, string> {
  const sessions = new Map<string, string>();
  for (const worker of chat?.workers ?? []) {
    if (worker.session_id && !sessions.has(worker.thread_root_id)) sessions.set(worker.thread_root_id, worker.session_id);
  }
  for (const thread of threads) {
    if (sessions.has(thread.rootId)) continue;
    const reply = thread.replies.findLast((message) => message.author === 'agent' && message.session_id);
    if (reply?.session_id) sessions.set(thread.rootId, reply.session_id);
  }
  return sessions;
}

/**
 * The open asks of each thread, oldest first: a question or permission whose
 * session is that thread's worker (`workSessions`, from `threadWorkSessions`).
 * Other kinds (approvals, access) are not answered in the chat.
 */
export function threadAsks(
  asks: readonly SessionAsk[] | undefined,
  workSessions: ReadonlyMap<string, string>
): Map<string, SessionAsk[]> {
  const rootBySession = new Map<string, string>();
  for (const [rootId, sessionId] of workSessions) rootBySession.set(sessionId, rootId);
  const byRoot = new Map<string, SessionAsk[]>();
  const sorted = [...(asks ?? [])].sort((a, b) => (a.asked_at < b.asked_at ? -1 : a.asked_at > b.asked_at ? 1 : 0));
  for (const ask of sorted) {
    if (ask.kind !== 'question' && ask.kind !== 'permission') continue;
    if (ask.kind === 'question' && !ask.question) continue;
    if (ask.kind === 'permission' && !ask.permission) continue;
    const rootId = rootBySession.get(ask.session_id) ?? rootBySession.get(ask.surface_session_id);
    if (!rootId) continue;
    const list = byRoot.get(rootId);
    if (list) list.push(ask);
    else byRoot.set(rootId, [ask]);
  }
  return byRoot;
}

/** A question ask as the card's request (`QuestionPrompt`). Mirrors `SessionPage`'s parked questions. */
export function askAsQuestion(ask: SessionAsk): QuestionRequest {
  return {
    id: ask.request_id,
    sessionID: ask.session_id,
    questions: (ask.question?.questions ?? []) as QuestionRequest['questions'],
  };
}

/** A permission ask as the card's request (`PermissionPromptCard`). Mirrors web's `BotAsks`. */
export function askAsPermission(ask: SessionAsk): PermissionRequest {
  const args = ask.permission?.args;
  return {
    id: ask.request_id,
    sessionID: ask.session_id,
    permission: ask.permission?.permission ?? '',
    patterns: ask.permission?.patterns ?? [],
    metadata: args && typeof args === 'object' ? (args as Record<string, unknown>) : {},
    always: ['*'],
  };
}

/** The status bar above the composer: the first thread (chat order) that waits on the person. */
export interface ThreadNeedingInput {
  rootId: string;
  /** The root's text as one short line; empty when the root is not loaded. */
  excerpt: string;
  /** How many threads wait, `except` left out. */
  count: number;
}

/**
 * The thread the status bar names, or null when none waits. `except` (the
 * thread the composer replies to now) is not named again.
 */
export function threadNeedingInput(
  asksByRoot: ReadonlyMap<string, readonly SessionAsk[]>,
  threads: readonly AgentChatThread[],
  except?: string | null
): ThreadNeedingInput | null {
  const waiting = threads.filter((thread) => thread.rootId !== except && (asksByRoot.get(thread.rootId)?.length ?? 0) > 0);
  const first = waiting[0];
  if (!first) return null;
  return { rootId: first.rootId, excerpt: threadExcerpt(first.root?.text ?? ''), count: waiting.length };
}

/**
 * The chat's sessions from before threads, newest first: its own session
 * (`session_id` when no worker holds it), then `previous_session_ids`. Web
 * reads the same list (`BotThreadedChat`'s history).
 */
export function earlierChatSessionIds(chat: Pick<BotChat, 'session_id' | 'previous_session_ids' | 'workers'>): string[] {
  const own = new Set((chat.workers ?? []).map((worker) => worker.session_id));
  const ids = [...(chat.session_id && !own.has(chat.session_id) ? [chat.session_id] : []), ...chat.previous_session_ids];
  return [...new Set(ids.filter(Boolean))];
}

/**
 * A notice as plain text: the markdown marks removed. A port of web's
 * `markdownToPlainText` (`packages/ui/src/workspace/spaces/space-timeline.ts`),
 * which mobile cannot import.
 */
export function noticePlainText(markdown: string): string {
  return withoutFences(markdown)
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^*\w])[*_]([^*_\n]+)[*_](?=[^*\w]|$)/g, '$1$2')
    .replace(/^>\s?/gm, '')
    .trim();
}

/** Fenced code keeps its body and loses the fences and the info line. */
function withoutFences(markdown: string): string {
  const parts = markdown.split('```');
  let out = parts[0]!;
  for (let i = 1; i < parts.length; i += 2) {
    const body = parts[i]!;
    const newline = body.indexOf('\n');
    if (i + 1 >= parts.length || newline === -1) out += '```' + body + (i + 1 < parts.length ? '```' + parts[i + 1] : '');
    else out += body.slice(newline + 1) + parts[i + 1];
  }
  return out;
}

/** The root's text as one short line, for the composer's "Replying to" chip. */
export function threadExcerpt(text: string, max = 80): string {
  const line = stripReferenceBlocks(text)
    .replace(/[`*_>#~[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** The toast a refused send shows (i18n key). */
export function sendErrorKey(error: unknown): 'bots.chat.threadLimit' | 'bots.chat.sendFailed' {
  return error instanceof ApiError && (error.code === 'bot_thread_limit' || error.status === 429)
    ? 'bots.chat.threadLimit'
    : 'bots.chat.sendFailed';
}
