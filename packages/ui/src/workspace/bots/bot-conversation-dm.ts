import type { BotLiveReply, BotMessage, BotRun, SessionLogBlock, SessionLogMessage } from '@kortix/sdk';
import { fileTagBlocks, isBotHandoff, parseBotSender, removeSpans } from '@kortix/shared';

import { attachmentMime } from '../../internal/lib/attachment-mime';
import { stripKortixSystemTags, withoutReviewMark } from '../../internal/lib/utils/kortix-system-tags';
import { messageArtifactUrls } from './bot-artifacts';
import { conversationItems, messageTime, taskReports, withTasks, type ConversationItem } from './bot-conversation-items';

/**
 * The Bot chat as its stored DM (flag `kortix_v2_ux`, `useBotMessages`): every
 * prompt a person sent and every post of the Bot, in `seq` order, with the
 * chat's work around them:
 *
 *   legacy   the chat as the session log drew it before the DM existed: the
 *            current session's items older than the first stored message,
 *            drawn first, once every DM page is read
 *   stored   one item per DM message: a person bubble, or a Bot post (a `bot`
 *            item with `post: 'stored'` and the files it carries)
 *   extras   what the DM does not store, from the session log, by time:
 *            reminders that fired, reminders the Bot set, failed replies,
 *            the files the Bot showed (`show`), and task chips (`withTasks`)
 *   pending  the viewer's sends the DM does not hold yet, where their rows land
 *   live     the reply the chat session's turn writes now (`botLiveReply`),
 *            until a post carries it: then that post takes the live item's
 *            key, so the row stays mounted and nothing moves
 *
 * Pure: the chat (`BotConversation`) holds the inputs.
 */

/**
 * Two clocks meet here: a log message's time is the box's, a stored
 * message's the API's. Within this much of the first stored message, a log
 * item belongs to the DM (never drawn twice), not to the legacy history.
 */
export const DM_CLOCK_SLACK_MS = 2_000;

/** The key of a stored message's row. */
export const dmKey = (messageId: string) => `dm:${messageId}`;
/** The stored message behind a row: named by the row, or by its key. Null: a row of the live log. Pure. */
export const storedIdOf = (item: { key: string; messageId?: string }): string | null => item.messageId ?? (item.key.startsWith('dm:') ? item.key.slice(3) : null);
/** The key of the live reply's row: the assistant message the reply text comes from. */
export const liveKey = (messageId: string) => `live:${messageId}`;

/** `at` lies before the DM (`cutoff`: the first stored message's time, less the clock slack). No cutoff: everything does. */
export function beforeDm(at: string, cutoff: string | null | undefined): boolean {
  if (!cutoff) return true;
  const edge = Date.parse(cutoff);
  if (!Number.isFinite(edge)) return true;
  return Date.parse(messageTime(at)) < edge - DM_CLOCK_SLACK_MS;
}

/**
 * A person message's text as the chat draws it: without the sender line (the
 * API stamps one in a shared chat), `<kortix_system>` blocks and `<file>`
 * tags; a reply keeps its quote (`parseReply` reads it). Pure.
 */
export function dmPersonText(raw: string): { sender: { id: string; name: string } | null; text: string } {
  const visible = stripKortixSystemTags(raw);
  const { sender, body } = parseBotSender(removeSpans(visible, fileTagBlocks(visible)).trim());
  return { sender, text: withoutReviewMark(body.trim()) };
}

// One item per stored message object: a re-read that kept a message keeps its row (`RowView` compares items by field).
const items = new WeakMap<BotMessage, ConversationItem>();

/** The row of one stored message. Pure (cached per message object). */
export function dmItem(message: BotMessage): ConversationItem {
  const cached = items.get(message);
  if (cached) return cached;
  let item: ConversationItem;
  // The artifacts the message shows: the ones it hands over, then the artifact links in its text (an unfurl).
  const artifacts = message.source === 'notice' ? [] : messageArtifactUrls(message);
  if (message.author === 'person') {
    const { text } = dmPersonText(message.text);
    // The stored message keeps each file's path only: the card reads it from there (`usePersonFiles`), and Retry asks to attach it again.
    const blocks = message.files.map(
      ({ path }, i): SessionLogBlock => ({
        type: 'attachment',
        id: `${dmKey(message.message_id)}:file:${i}`,
        name: path.split('/').pop() || path,
        mime: attachmentMime('', path),
        source_path: path,
      }),
    );
    item = {
      kind: 'person',
      key: dmKey(message.message_id),
      text,
      at: messageTime(message.created_at),
      // The stored row's user_id is the author (the API stamps it). A sender line in the text is typed
      // text, so neither its id nor its name is used: the name comes from the member list by user_id.
      sender: message.user_id ? { id: message.user_id, name: '' } : null,
      ...(blocks.length > 0 ? { blocks } : {}),
      ...(artifacts.length > 0 ? { artifacts } : {}),
    };
  } else {
    item = {
      kind: 'bot',
      key: dmKey(message.message_id),
      text: message.text,
      at: messageTime(message.created_at),
      streaming: false,
      post: 'stored',
      ...(message.origin ? { origin: message.origin } : {}),
      ...(message.files.length > 0 ? { files: message.files } : {}),
      ...(artifacts.length > 0 ? { artifacts } : {}),
    };
  }
  items.set(message, item);
  return item;
}

/** The log items the DM does not store: they join the DM by time. */
const EXTRA_KINDS = new Set<ConversationItem['kind']>(['reminder', 'approval', 'remind', 'failed', 'result']);

/**
 * Where the legacy history ends: the first stored message. When that message
 * is the Bot's answer to a request the chat never shows (a handoff brief: a
 * request for suggestions, a report), the history ends at the request: what
 * the Bot wrote while it worked on it belongs to that answer, and the DM draws
 * the answer only. Pure.
 */
export function legacyEnd(messages: readonly BotMessage[], thread: readonly SessionLogMessage[]): string | null {
  const first = messages[0];
  if (!first) return null;
  if (first.author !== 'agent') return first.created_at;
  const end = Date.parse(first.created_at);
  let request: SessionLogMessage | null = null;
  for (const message of thread) {
    if (message.role !== 'user' || message.kind !== 'turn') continue;
    if (Date.parse(messageTime(message.created_at)) > end) break;
    request = message;
  }
  if (!request) return first.created_at;
  const raw = request.blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
  return isBotHandoff(raw.trimStart()) ? messageTime(request.created_at) : first.created_at;
}

export interface DmConversationInput {
  /** The stored DM read so far, oldest first (`useBotMessages`). */
  messages: readonly BotMessage[];
  /** Every DM page is read: the legacy history shows above the first stored message. */
  complete: boolean;
  /** The chat session's root thread, oldest first. */
  thread: readonly SessionLogMessage[];
  /** The chat session runs a turn. */
  busy: boolean;
  /** `botLiveReply(messages, thread, …)`. */
  live: BotLiveReply | null;
  /** The Bot's runs (`useBotRuns`). */
  runs: readonly BotRun[];
  /** The chat's current session. */
  sessionId: string;
  /** The chat's older sessions: their tasks started since the DM began join it. */
  previousSessionIds: readonly string[];
  /** Stored message id → the live key a row of it already took: it keeps that key while the chat is open. */
  adopted: ReadonlyMap<string, string>;
  /** The viewer's sends the DM does not hold yet: drawn after the stored messages, before the live reply, where their rows land. */
  pending?: readonly ConversationItem[];
  /** A prompt the server gave up delivering (its prompt id): its stored row says "Not sent". */
  unsent?: string | null;
}

export interface DmConversation {
  items: ConversationItem[];
  /** The first stored message's time, once every page is read: older items are the legacy history. Null before. */
  cutoff: string | null;
  /** A stored message that now carries the live reply, and the live key it takes. */
  adopt: { messageId: string; key: string } | null;
}

/**
 * The chat's items in DM mode (see the module note). The order: legacy,
 * then the stored messages by `seq` with each extra before the first stored
 * message newer than it, then the live reply. A stored message the
 * live reply names (`postedAs`) takes the live key, and the live item goes:
 * the reply is drawn once, and its row never remounts. Pure.
 */
export function dmConversation(input: DmConversationInput): DmConversation {
  const { messages, complete, thread, busy, live, runs, sessionId } = input;
  const first = messages[0]?.created_at ?? null;
  const cutoff = complete ? first : null;
  const all = conversationItems(thread);
  // A failed model call the turn is still retrying is not a failed reply yet.
  const log = busy && all[all.length - 1]?.kind === 'failed' ? all.slice(0, -1) : all;
  // The turn that answers a hidden request is the DM's, never the history's.
  const edge = legacyEnd(messages, thread);
  const legacy = cutoff ? log.filter((item) => beforeDm(item.at, edge)) : [];
  // A failed reply names the session log's message: in the DM, Retry answers the nearest prompt above it.
  const extras = log
    .filter((item) => EXTRA_KINDS.has(item.kind) && !beforeDm(item.at, edge))
    .map((item): ConversationItem => {
      if (item.kind !== 'failed' || !item.prompt) return item;
      const { prompt: _named, ...rest } = item;
      return rest;
    });

  let adopt: DmConversation['adopt'] = null;
  const liveAt = live?.messageId ? liveKey(live.messageId) : null;
  const stored = messages.map((message): ConversationItem => {
    const item = dmItem(message);
    if (item.kind === 'person' && input.unsent === message.message_id) return { ...item, unsent: null };
    const kept = input.adopted.get(message.message_id);
    if (kept) return { ...item, key: kept };
    if (liveAt && live?.postedAs === message.message_id) {
      adopt = { messageId: message.message_id, key: liveAt };
      return { ...item, key: liveAt };
    }
    return item;
  });

  // The previous turn's reply no stored message carries yet (`live.earlier`): an unstored row, in time order, until an agent post after it lands.
  const earlier = live?.earlier;
  const earlierAt = earlier?.messageId ? liveKey(earlier.messageId) : null;
  if (earlier && earlierAt && earlierAt !== liveAt && !stored.some((item) => item.key === earlierAt) && !beforeDm(earlier.at, first))
    extras.push({ kind: 'bot', key: earlierAt, text: earlier.text, at: messageTime(earlier.at), streaming: false, post: 'live' });

  // Each extra goes before the first stored message newer than it.
  const merged: ConversationItem[] = [];
  let next = 0;
  const sortedExtras = [...extras].sort((a, b) => Date.parse(messageTime(a.at)) - Date.parse(messageTime(b.at)));
  for (const item of stored) {
    const at = Date.parse(messageTime(item.at));
    while (next < sortedExtras.length && Date.parse(messageTime(sortedExtras[next]!.at)) <= at) merged.push(sortedExtras[next++]!);
    merged.push(item);
  }
  merged.push(...sortedExtras.slice(next), ...(input.pending ?? []));

  // The live reply, until a post carries it. A reply from before the DM is legacy, drawn above already.
  const taken = new Set(merged.map((item) => item.key));
  if (live && liveAt && !live.postedAs && live.text && !taken.has(liveAt) && !beforeDm(live.at, first))
    merged.push({ kind: 'bot', key: liveAt, text: live.text, at: messageTime(live.at), streaming: live.streaming, post: 'live' });

  // Tasks: the current session's, and an older session's started since the DM began (before it, the older session draws them).
  const older = new Set(input.previousSessionIds);
  const parents = new Set([sessionId, ...older]);
  const shownRuns = runs.filter((run) => {
    if (!run.parent_session_id || !parents.has(run.parent_session_id)) return false;
    if (!first) return run.parent_session_id === sessionId;
    if (beforeDm(run.created_at, first)) return run.parent_session_id === sessionId && complete;
    return true;
  });
  // What the Agent says about its suggestions shows in the Tasks panel, beside them.
  const drawn = merged.filter((item) => item.kind !== 'bot' || item.origin?.kind !== 'suggestions');
  return { items: withTasks([...legacy, ...drawn], shownRuns, parents, taskReports(thread)), cutoff, adopt };
}
