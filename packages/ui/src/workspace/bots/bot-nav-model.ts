import type { Bot, BotRun } from '@kortix/sdk';
import { isMyKortixAgentName, MY_KORTIX_AGENT_NAME } from '@kortix/shared';

import { isMyKortixBot } from '../../lib/bot-identity';

/**
 * The pure rules behind the Bots column and the All bots page: which Bot sits
 * in which tab, how the Needs-you items and the working sessions group, and
 * the short labels they show. No React, no I/O: the tests read them directly.
 */

export type BotsTab = 'personal' | 'team';

/**
 * The All bots tab of a Bot. Personal: My Kortix (every person has their own
 * one-to-one chat with it), and a Bot the caller created as Personal while it
 * is not shared with the workspace. Team: a Bot shared with the workspace
 * (`visibility: 'workspace'`, a shared Personal Bot too), and every other Bot
 * the caller may use.
 */
export function botsTabOf(
  bot: Pick<Bot, 'bot_id'> & { builtin?: boolean; personal?: boolean; visibility?: Bot['visibility'] },
): BotsTab {
  if (isMyKortixBot(bot)) return 'personal';
  if (bot.visibility === 'workspace') return 'team';
  return bot.personal === true ? 'personal' : 'team';
}

/** The Bots of one tab, in the API's order (My Kortix first). */
export function botsInTab<
  T extends Pick<Bot, 'bot_id'> & { builtin?: boolean; personal?: boolean; visibility?: Bot['visibility'] },
>(
  bots: readonly T[],
  tab: BotsTab,
): T[] {
  return bots.filter((bot) => botsTabOf(bot) === tab);
}

/**
 * Whether the sidebar draws the `chat` layout (the Spaces list). With
 * `kortix_v2_ux` on the sidebar has one layout, and `/chat` and `/dm/<agent>`
 * open the Bot instead, so `chat` no longer changes the sidebar.
 */
export function chatSidebarLayout(flags: { chat: boolean; kortixBot: boolean }): boolean {
  return flags.chat && !flags.kortixBot;
}

/** What a Bot row reports in its trailing lane, most urgent first. */
export const BOT_ROW_SIGNALS = ['needs_you', 'unread', 'working'] as const;
export type BotRowSignal = (typeof BOT_ROW_SIGNALS)[number];

/**
 * A Bot row's one signal in its trailing lane: `needs_you` (a question, an
 * approval or a permission waits for the caller), else `unread` (the Bot wrote
 * since the caller last read the chat: a result is ready), else `working` (one
 * of its tasks works), else none. Never a count: the Tasks row counts task
 * work. Pure.
 */
export function botRowSignal(
  bot: Pick<Bot, 'status'> & { archived_at?: string | null; unread?: boolean; working_count?: number; needs_you_count?: number },
): BotRowSignal | null {
  if (bot.archived_at) return null;
  if ((bot.needs_you_count ?? 0) > 0 || bot.status === 'waiting') return 'needs_you';
  if (bot.unread) return 'unread';
  if ((bot.working_count ?? 0) > 0 || bot.status === 'working') return 'working';
  return null;
}

/**
 * The Bot an agent's chat route opens with `kortix_v2_ux` on: `/chat` (no name:
 * My Kortix) and `/dm/<agent>` go to that agent's Bot. Every primary agent is
 * a Bot, and a Bot's id is its agent name; My Kortix's legacy name maps to its
 * current one. Null for a blank name. Pure.
 */
export function botIdForAgentChat(agentName?: string | null): string | null {
  if (agentName === undefined || agentName === null) return MY_KORTIX_AGENT_NAME;
  const name = agentName.trim();
  if (!name) return null;
  return isMyKortixAgentName(name) ? MY_KORTIX_AGENT_NAME : name;
}

/**
 * Whether the sidebar lists the Bots on a Bot page, so the page draws no
 * column of its own: the plain sidebar lists them under its Bots row, and the
 * icon rail (`sidebar_rail`) in its Bots panel. The agent rail (`agent_rail`)
 * takes over the sidebar and shows an agent there, so the Bots page keeps its
 * own column. On a phone the chat stands alone.
 */
export function sidebarListsBots(flags: { agentRail: boolean; mobile: boolean }): boolean {
  return !flags.mobile && !flags.agentRail;
}

/**
 * The Bots the main sidebar lists: the first `limit` in the API's order. The
 * open Bot always shows: past the limit it takes the last place. `more` is
 * how many the list leaves out (the Bots page lists them all). Pure.
 */
export function sidebarBotRows<T extends Pick<Bot, 'bot_id'>>(
  bots: readonly T[],
  openBotId: string | null,
  limit: number,
): { rows: T[]; more: number } {
  if (bots.length <= limit) return { rows: [...bots], more: 0 };
  const rows = bots.slice(0, limit);
  const open = openBotId ? bots.find((bot) => bot.bot_id === openBotId) : undefined;
  if (open && !rows.includes(open)) rows[limit - 1] = open;
  return { rows, more: bots.length - limit };
}

/**
 * The web path of an item. The API writes `href` relative to the workspace
 * (`/review?item=…`, `/sessions/<id>`), so it goes under the workspace base.
 * A path that already starts with the base stays as it is. Null for a value
 * that is not a path, so a bad item never navigates off the app.
 */
export function needsYouPath(base: string, href: string): string | null {
  if (!href.startsWith('/') || href.startsWith('//')) return null;
  if (href === base || href.startsWith(`${base}/`) || href.startsWith(`${base}?`)) return href;
  return `${base}${href}`;
}

export interface BotRunGroup {
  botId: string;
  runs: BotRun[];
}

/**
 * Working sessions grouped by Bot. In a group the running ones come first,
 * then the newest. Groups follow their newest session, so the Bot that moved
 * last is on top.
 */
export function groupRunsByBot(runs: readonly BotRun[]): BotRunGroup[] {
  const groups = new Map<string, BotRun[]>();
  for (const run of runs) {
    const list = groups.get(run.bot_id);
    if (list) list.push(run);
    else groups.set(run.bot_id, [run]);
  }
  const newest = (list: readonly BotRun[]) => list.reduce((max, run) => (run.created_at > max ? run.created_at : max), '');
  return [...groups.entries()]
    .map(([botId, list]) => ({
      botId,
      runs: [...list].sort(
        (a, b) =>
          Number(b.status === 'running') - Number(a.status === 'running') || b.created_at.localeCompare(a.created_at),
      ),
    }))
    .sort((a, b) => newest(b.runs).localeCompare(newest(a.runs)));
}

/** `groupRunsByBot`, without the groups of a Bot the list does not hold (a disabled agent's Bot, for one). Pure. */
export function groupRunsOfBots(runs: readonly BotRun[], bots: readonly Pick<Bot, 'bot_id'>[]): BotRunGroup[] {
  const ids = new Set(bots.map((bot) => bot.bot_id));
  return groupRunsByBot(runs).filter((group) => ids.has(group.botId));
}

/** One Bot's sessions, running first, then the newest: for its card on the All bots page. */
export function runsOfBot(runs: readonly BotRun[] | undefined, botId: string): BotRun[] {
  return groupRunsByBot((runs ?? []).filter((run) => run.bot_id === botId))[0]?.runs ?? [];
}

/** The second line of a Bot row: the last message ("You: " before the caller's own), else the description, else null. */
export function botRowPreview(
  bot: Pick<Bot, 'description'> & { last_message?: Bot['last_message'] },
  youPrefix: (text: string) => string,
): string | null {
  const text = bot.last_message?.text?.trim();
  if (text) return bot.last_message?.from === 'person' ? youPrefix(text) : text;
  const description = bot.description?.trim();
  return description ? description : null;
}

/** Whether a text matches a search needle (already lowercased and trimmed). */
export function botMatches(bot: Pick<Bot, 'name' | 'description'>, needle: string): boolean {
  return !needle || `${bot.name} ${bot.description ?? ''}`.toLowerCase().includes(needle);
}
