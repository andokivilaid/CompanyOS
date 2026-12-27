import { reportPromptTiming, type PromptTimingReport } from '../rest/projects-client/prompt-timings';
import type { SessionLogMessage } from '../session-log/types';

/**
 * Time to first output as the person sees it: from Send to the reply's first
 * content on screen. A host notes each send once its prompt POST answers
 * (`startReplyTiming`), and the session view hands every transcript change to
 * `observeReplyTiming`. When the prompt's reply shows its first text,
 * reasoning, tool call or attachment, the steps go to the API once
 * (`reportPromptTiming`), which adds them to the prompt's speed record.
 * A running session can show the whole reply before the POST answers: a host
 * that holds the session over its POST (`holdReplyTiming`) keeps when each
 * reply first showed, and the report, sent at the answer, starts from then.
 *
 * The notes live at module level, so a send from one screen (a new session from
 * the home composer) is timed by the session screen it navigates to. A prompt
 * whose reply does not show within 10 minutes is dropped. Reporting never
 * throws.
 */

/**
 * A send to time, noted once the server holds the prompt. Name the prompt by
 * `messageId` (the id the prompt POST answered), or `first` for a prompt sent
 * with the session create. A start that names neither is ignored.
 */
export interface ReplyTimingStart {
  projectId: string;
  sessionId: string;
  messageId?: string;
  first?: boolean;
  /** When the person pressed Send, in ms on this client's clock. */
  enterAtMs: number;
  /** When the prompt request left. Omit when this client did not send it. */
  requestAtMs?: number;
  /** When the prompt request was answered. Default: now, when `requestAtMs` is given. */
  answeredAtMs?: number;
  /**
   * The session's transcript at Send, when the host has it. Replies already in
   * it are never this prompt's. Without it, the first look after Send counts.
   */
  messages?: readonly SessionLogMessage[];
}

/** @internal The timer behind `startReplyTiming` / `observeReplyTiming`, with its clock and transport injectable. */
export interface ReplyTimer {
  hold(sessionId: string, messages: readonly SessionLogMessage[] | undefined): () => void;
  start(input: ReplyTimingStart): void;
  observe(sessionId: string, messages: readonly SessionLogMessage[] | undefined): void;
}

/** A send whose reply has not shown within this long is dropped. */
const REPLY_TIMING_TTL_MS = 10 * 60_000;

interface PendingReply {
  projectId: string;
  sessionId: string;
  /** Null: the session's first prompt. */
  messageId: string | null;
  enterAtMs: number;
  requestAtMs?: number;
  answeredAtMs?: number;
  /** When the timer noted the send (`startReplyTiming`). */
  notedAtMs: number;
  /** Assistant messages that showed content before this send. */
  before?: Set<string>;
  /** Prompts on screen at Send: a reply that names one is that prompt's. */
  earlierPrompts?: Set<string>;
}

/** One session's notes, kept while a send of it waits for its reply or a prompt POST of it is open. */
interface SessionNotes {
  pending: Set<PendingReply>;
  /** Replies a send already took, so no later send takes them. */
  taken: Set<string>;
  /** When each reply first showed (-Infinity: on screen at the Send of a held POST). */
  shownAt: Map<string, number>;
  /** Replies first seen while a POST was open: any of them may be a re-minted prompt's. */
  unsure: Set<string>;
  /** Prompt POSTs open, and the latest transcript seen since the first. */
  holds: number;
  messages?: readonly SessionLogMessage[];
}

/** The message shows something the person can see. */
function showsContent(message: SessionLogMessage): boolean {
  return message.blocks.some((block) => {
    if (block.type === 'text' || block.type === 'reasoning') return block.text.trim().length > 0;
    return block.type === 'tool_call' || block.type === 'attachment';
  });
}

/** Assistant messages of the transcript that show content. */
function shownReplies(messages: readonly SessionLogMessage[] | undefined): SessionLogMessage[] {
  return (messages ?? []).filter((message) => message.role === 'assistant' && showsContent(message));
}

/** Replies no other send took. */
function freeReplies(replies: readonly SessionLogMessage[], taken: ReadonlySet<string>): SessionLogMessage[] {
  return replies.filter((message) => !taken.has(message.message_id));
}

/** Each message's nearest prompt before it, by transcript: one pass per transcript, as observe runs on every delta. */
const nearestPrompts = new WeakMap<readonly SessionLogMessage[], Map<string, string | undefined>>();

/** The prompt the transcript gives `reply` to: the one it names, else the nearest prompt before it. */
function ownerOf(reply: SessionLogMessage, messages: readonly SessionLogMessage[]): string | undefined {
  if (reply.reply_to) return reply.reply_to;
  let nearest = nearestPrompts.get(messages);
  if (!nearest) {
    nearest = new Map();
    let prompt: string | undefined;
    for (const message of [...messages].sort((a, b) => a.seq - b.seq)) {
      if (message.role === 'user') prompt = message.message_id;
      else nearest.set(message.message_id, prompt);
    }
    nearestPrompts.set(messages, nearest);
  }
  return nearest.get(reply.message_id);
}

/** The reply the transcript pairs with prompt `id`. */
function pairedReply(
  id: string,
  messages: readonly SessionLogMessage[],
  free: readonly SessionLogMessage[],
): SessionLogMessage | undefined {
  return free.find((message) => ownerOf(message, messages) === id);
}

/**
 * The transcript gives `reply` to another prompt: one on screen at Send,
 * another waiting send, one whose reply another send took, or, when it comes
 * after this prompt's message, any other prompt.
 */
function othersReply(
  entry: PendingReply,
  reply: SessionLogMessage,
  messages: readonly SessionLogMessage[],
  notes: SessionNotes,
): boolean {
  const owner = ownerOf(reply, messages);
  if (owner === undefined || owner === entry.messageId) return false;
  if (entry.earlierPrompts?.has(owner)) return true;
  for (const other of notes.pending) if (other !== entry && other.messageId === owner) return true;
  if (messages.some((message) => notes.taken.has(message.message_id) && ownerOf(message, messages) === owner)) return true;
  const prompt = messages.find((message) => message.role === 'user' && message.message_id === entry.messageId);
  return prompt !== undefined && reply.seq > prompt.seq;
}

/**
 * The prompt's reply, among replies no other send took: the one the transcript
 * pairs with it. Else, for the first prompt, the first reply. Else a guess for
 * a prompt whose id the drain re-minted (its echo and reply carry an id this
 * client never saw): the first reply that showed after its Send and that the
 * transcript does not give to another prompt. No guess while a reply first
 * seen during an open POST (`unsure`) may be this prompt's: guessing would
 * time a later message. Sends are matched in Send order, so queued prompts take
 * their replies in order whatever order their POSTs answer in.
 */
function replyOf(
  entry: PendingReply,
  messages: readonly SessionLogMessage[],
  replies: readonly SessionLogMessage[],
  notes: SessionNotes,
): { reply: SessionLogMessage; paired: boolean } | undefined {
  const id = entry.messageId;
  const free = freeReplies(replies, notes.taken);
  const paired = id === null ? undefined : pairedReply(id, messages, free);
  if (paired) return { reply: paired, paired: true };
  if (id === null) return free[0] && { reply: free[0], paired: false };
  const ours = (message: SessionLogMessage) => !othersReply(entry, message, messages, notes);
  if (free.some((message) => notes.unsure.has(message.message_id) && ours(message))) return undefined;
  const guess = free.find((message) => !entry.before?.has(message.message_id) && ours(message));
  return guess && { reply: guess, paired: false };
}

function reportOf(pending: PendingReply, visibleAtMs: number): PromptTimingReport {
  const report: PromptTimingReport = pending.messageId === null ? { first: true } : { message_id: pending.messageId };
  // A clock that ran backwards gives no step rather than a negative one.
  if (pending.requestAtMs !== undefined && pending.requestAtMs >= pending.enterAtMs) {
    report.client_send_ms = pending.requestAtMs - pending.enterAtMs;
    if (pending.answeredAtMs !== undefined && pending.answeredAtMs >= pending.requestAtMs) {
      report.client_post_ms = pending.answeredAtMs - pending.requestAtMs;
    }
  }
  report.client_visible_ms = Math.max(0, visibleAtMs - pending.enterAtMs);
  return report;
}

/** @internal A timer with its own notes; tests inject the clock and the transport. */
export function createReplyTimer(deps: {
  now?: () => number;
  report?: (projectId: string, sessionId: string, report: PromptTimingReport) => Promise<unknown>;
} = {}): ReplyTimer {
  const now = deps.now ?? (() => Date.now());
  const report = deps.report ?? reportPromptTiming;
  // By session id. A session with no waiting send and no open POST has no notes.
  const sessions = new Map<string, SessionNotes>();

  const notesOf = (sessionId: string): SessionNotes => {
    let notes = sessions.get(sessionId);
    if (!notes) {
      notes = { pending: new Set(), taken: new Set(), holds: 0, shownAt: new Map(), unsure: new Set() };
      sessions.set(sessionId, notes);
    }
    return notes;
  };
  const settle = (sessionId: string, notes: SessionNotes) => {
    if (notes.holds === 0 && notes.pending.size === 0) sessions.delete(sessionId);
  };
  const send = (entry: PendingReply, reply: SessionLogMessage, notes: SessionNotes, visibleAtMs: number) => {
    notes.taken.add(reply.message_id);
    try {
      report(entry.projectId, entry.sessionId, reportOf(entry, visibleAtMs)).catch(() => undefined);
    } catch {
      // A transport that throws before it returns a promise: timing is never worth a crash.
    }
  };

  return {
    hold(sessionId, messages) {
      const notes = notesOf(sessionId);
      // Replies on screen at Send showed before it.
      for (const message of shownReplies(messages)) if (!notes.shownAt.has(message.message_id)) notes.shownAt.set(message.message_id, -Infinity);
      notes.holds += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        notes.holds -= 1;
        settle(sessionId, notes);
      };
    },
    start(input) {
      const messageId = input.first ? null : input.messageId;
      if (messageId === undefined || messageId === '') return;
      if (now() - input.enterAtMs > REPLY_TIMING_TTL_MS) return;
      const { requestAtMs } = input;
      const entry: PendingReply = {
        projectId: input.projectId,
        sessionId: input.sessionId,
        messageId,
        enterAtMs: input.enterAtMs,
        notedAtMs: now(),
        ...(requestAtMs !== undefined ? { requestAtMs, answeredAtMs: input.answeredAtMs ?? now() } : {}),
        ...(input.messages
          ? {
              before: new Set(shownReplies(input.messages).map((message) => message.message_id)),
              earlierPrompts: new Set(input.messages.filter((message) => message.role === 'user').map((message) => message.message_id)),
            }
          : {}),
      };
      const notes = notesOf(input.sessionId);
      // A reply that showed while the POST was open: only the transcript's own pairing names it.
      const early = notes.holds > 0 ? notes.messages : undefined;
      if (messageId !== null && early) {
        const shownAt = (message: SessionLogMessage) => notes.shownAt.get(message.message_id) ?? -Infinity;
        const free = freeReplies(shownReplies(early), notes.taken);
        const paired = pairedReply(messageId, early, free);
        if (paired && shownAt(paired) >= input.enterAtMs) {
          send(entry, paired, notes, shownAt(paired));
          return;
        }
      }
      notes.pending.add(entry);
    },
    observe(sessionId, messages) {
      // Runs on every transcript change, streaming deltas included.
      if (sessions.size === 0) return;
      const at = now();
      for (const [id, notes] of sessions) {
        for (const entry of notes.pending) if (at - entry.enterAtMs > REPLY_TIMING_TTL_MS) notes.pending.delete(entry);
        settle(id, notes);
      }
      const notes = sessions.get(sessionId);
      if (!notes || !messages) return;
      const replies = shownReplies(messages);
      if (notes.holds > 0) notes.messages = messages;
      for (const message of replies) {
        if (notes.shownAt.has(message.message_id)) continue;
        notes.shownAt.set(message.message_id, at);
        if (notes.holds > 0) notes.unsure.add(message.message_id);
      }
      for (const entry of [...notes.pending].sort((a, b) => a.enterAtMs - b.enterAtMs)) {
        entry.before ??= new Set(replies.map((message) => message.message_id));
        const match = replyOf(entry, messages, replies, notes);
        if (!match) continue;
        notes.pending.delete(entry);
        // From when the reply first showed: since Send for a reply the transcript pairs, since the
        // timer noted the send for one it takes by position or guess.
        const shownAt = notes.shownAt.get(match.reply.message_id);
        const since = match.paired ? entry.enterAtMs : entry.notedAtMs;
        send(entry, match.reply, notes, shownAt !== undefined && shownAt >= since ? shownAt : at);
      }
      settle(sessionId, notes);
    },
  };
}

const replyTimer = createReplyTimer();

/**
 * Hold a session while a timed send's prompt POST is open, so a reply that
 * shows before the POST answers keeps the time it first showed. Call it before
 * the POST with the transcript at Send (replies in it are never this send's);
 * call the returned release once the POST settles, after `startReplyTiming`
 * when the POST accepted the prompt. A refused send just releases: it reports
 * nothing.
 */
export function holdReplyTiming(sessionId: string, messages: readonly SessionLogMessage[] | undefined): () => void {
  return replyTimer.hold(sessionId, messages);
}

/** Note a send whose reply this client times. Call it when the prompt POST answers. */
export function startReplyTiming(input: ReplyTimingStart): void {
  replyTimer.start(input);
}

/** Hand the session's transcript to the timer: call it on every change of the messages the session view renders. */
export function observeReplyTiming(sessionId: string, messages: readonly SessionLogMessage[] | undefined): void {
  replyTimer.observe(sessionId, messages);
}
