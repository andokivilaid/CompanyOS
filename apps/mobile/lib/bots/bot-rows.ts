/**
 * The pure rules behind the drawer's Bots section (flag `kortix_bot`): the one
 * status a Bot row shows, the asks of a Bot that wait in a session other than
 * its chat, and what a Bot row tap does once its chat answered. No React, no
 * I/O: `bot-rows.test.ts` reads them directly.
 */

import type { Bot, NeedsYouItem } from '@kortix/sdk';
import { isMyKortixAgentName } from '@kortix/shared/my-kortix-agent';

/** The one quiet status at a Bot row's end. */
export type BotRowStatus = { kind: 'needs-you'; count: number } | { kind: 'working' } | null;

/**
 * Items that wait on the viewer win (a count), else a running session (a
 * dot), else nothing. `byBot` is the Needs-you feed's `by_bot`: once it has
 * answered it is the count every surface shows; before that, the Bot list's.
 */
export function botRowStatus(
  bot: Pick<Bot, 'bot_id' | 'status' | 'archived_at'> & { needs_you_count?: number; working_count?: number },
  byBot?: Readonly<Record<string, number>>
): BotRowStatus {
  if (bot.archived_at) return null;
  const count = byBot ? (byBot[bot.bot_id] ?? 0) : (bot.needs_you_count ?? 0);
  if (count > 0) return { kind: 'needs-you', count };
  if ((bot.working_count ?? 0) > 0 || bot.status === 'working') return { kind: 'working' };
  return null;
}

/** The Bots the drawer lists: not archived, in the API's order (My Kortix first). */
export function drawerBots<T extends Pick<Bot, 'archived_at'>>(bots: readonly T[] | undefined): T[] {
  return (bots ?? []).filter((bot) => !bot.archived_at);
}

/** The pixel mark a Bot wears: My Kortix's own, else its slug. */
export function botMarkSlug(bot: Pick<Bot, 'bot_id'> & { builtin?: boolean }): string {
  return bot.builtin === true || isMyKortixAgentName(bot.bot_id) ? 'mykortix' : bot.bot_id;
}

/** One session of a Bot that waits on the viewer: its newest item's title. */
export interface BotSessionAsk {
  sessionId: string;
  title: string;
}

const SESSION_HREF = /^\/sessions\/([^/?#]+)$/;
const BOT_HREF = /^\/bot\/([^/?#]+)$/;
const REVIEW_HREF = /^\/review(?:[?#].*)?$/;
const GOAL_HREF = /^\/goals\/([^/?#]+)$/;

/**
 * Where an item's `href` is answered on mobile:
 * - `/sessions/<id>` → that session (the ask's surface)
 * - `/bot/<slug>` → the Bot's current chat (an ask its chat answers)
 * - `/review…` → the Review page (it lists reviews, changes and connector calls;
 *   it opens on its Needs you segment, not on the one item)
 * - `/goals/<id>` → the native Goals page
 * - anything else → null, the row is not tappable
 */
export type NeedsYouTarget =
  | { kind: 'session'; sessionId: string }
  | { kind: 'bot'; botId: string }
  | { kind: 'review' }
  | { kind: 'goal'; goalId: string };

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function needsYouTarget(href: string): NeedsYouTarget | null {
  const session = SESSION_HREF.exec(href);
  if (session) {
    const sessionId = decodeSegment(session[1]);
    return sessionId ? { kind: 'session', sessionId } : null;
  }
  const bot = BOT_HREF.exec(href);
  if (bot) {
    const botId = decodeSegment(bot[1]);
    return botId ? { kind: 'bot', botId } : null;
  }
  const goal = GOAL_HREF.exec(href);
  if (goal) {
    const goalId = decodeSegment(goal[1]);
    return goalId ? { kind: 'goal', goalId } : null;
  }
  return REVIEW_HREF.test(href) ? { kind: 'review' } : null;
}

/**
 * A Bot's open items that wait in a session other than its chat, one row per
 * session, newest first (the feed's order). A row opens the session that
 * answers the ask: the item's `href` (`/sessions/<id>`, the ask's surface),
 * not its `session_id` (the session that asked, maybe a sub-agent). The
 * chat's own asks link to `/bot/<slug>` and show in the chat; a review, a
 * connector call or a goal belongs to the Review row. `hide`: sessions the
 * drawer already lists under "Needs you".
 */
export function botSessionAsks(
  items: readonly Pick<NeedsYouItem, 'bot_id' | 'href' | 'title'>[] | undefined,
  botId: string,
  hide: ReadonlySet<string> = new Set()
): BotSessionAsk[] {
  const rows: BotSessionAsk[] = [];
  const seen = new Set<string>();
  for (const item of items ?? []) {
    if (item.bot_id !== botId) continue;
    const target = needsYouTarget(item.href);
    if (target?.kind !== 'session') continue;
    const { sessionId } = target;
    if (hide.has(sessionId) || seen.has(sessionId)) continue;
    seen.add(sessionId);
    rows.push({ sessionId, title: item.title });
  }
  return rows;
}

/**
 * The Bot whose chat `sessionId` is. The Bot list's `chat_session_id` decides,
 * so the header is the same after a relaunch, a notification or a drawer tap.
 * `opened` (session id → Bot id, the chats this screen opened) fills in until
 * the list names a chat: a first chat, or a server without the field.
 */
export function botIdForSession(
  bots: readonly (Pick<Bot, 'bot_id'> & { chat_session_id?: string | null })[] | undefined,
  sessionId: string | null,
  opened: Readonly<Record<string, string>> = {}
): string | null {
  if (!sessionId || !bots) return null;
  const owner = bots.find((bot) => bot.chat_session_id === sessionId);
  if (owner) return owner.bot_id;
  const botId = opened[sessionId];
  return botId && bots.some((bot) => bot.bot_id === botId) ? botId : null;
}

/**
 * After a Bot row tap, once this mount's chat read answered: open the chat's
 * current session, or nothing when that session already shows (a reopen
 * would reconnect the thread on screen).
 */
export function botChatOpenMove(chatSessionId: string, shownSessionId: string | null): 'open' | 'none' {
  return chatSessionId === shownSessionId ? 'none' : 'open';
}

/**
 * Whether the visible chat marks its Bot read now. Once per unread reply
 * (`lastMessageAt`): an optimistic mark the server refuses puts `unread` back,
 * and the same reply is not marked again, so a failing server sees no loop.
 */
export function shouldMarkBotRead(input: {
  visible: boolean;
  unread: boolean;
  markKey: string;
  lastMarkedKey: string | null;
}): boolean {
  return input.visible && input.unread && input.markKey !== input.lastMarkedKey;
}
