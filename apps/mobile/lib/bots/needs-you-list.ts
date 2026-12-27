/**
 * The pure rules behind the Needs you page (flag `kortix_bot`,
 * `components/bots/NeedsYouPage.tsx`): the order of its rows and the mark
 * each row wears. Where a row opens is `needsYouTarget` (`bot-rows.ts`). No
 * React, no I/O: `needs-you-list.test.ts` reads them directly.
 */

import type { Bot, NeedsYouItem, NeedsYouKind } from '@kortix/sdk';

import { botMarkSlug } from './bot-rows';

/** Web's order (`NEEDS_YOU_KIND_ORDER`, packages/ui bot-nav-model): what blocks an agent first. */
export const NEEDS_YOU_KIND_ORDER: readonly NeedsYouKind[] = [
  'question',
  'permission',
  'approval',
  'access',
  'review',
  'change_request',
  'goal',
];

/**
 * One list in kind order, newest first inside a kind (the feed's order), as
 * web's `sortNeedsYou`: the row's kind label tells the kinds apart, so there
 * are no group headers. A kind this build does not know goes last.
 */
export function sortNeedsYou<T extends Pick<NeedsYouItem, 'kind'>>(items: readonly T[] | undefined): T[] {
  const rank = (kind: string) => {
    const index = (NEEDS_YOU_KIND_ORDER as readonly string[]).indexOf(kind);
    return index === -1 ? NEEDS_YOU_KIND_ORDER.length : index;
  };
  // `sort` is stable: the feed's newest-first order holds inside a kind.
  return [...(items ?? [])].sort((a, b) => rank(a.kind) - rank(b.kind));
}

/**
 * The pixel mark a row wears: its Bot's (My Kortix's own for the built-in
 * one), else the agent of the session that asked, else the Kortix mark (an item
 * no session asked, such as a goal or a review).
 */
export function needsYouMarkSlug(
  item: Pick<NeedsYouItem, 'bot_id' | 'agent_name'>,
  bots: readonly (Pick<Bot, 'bot_id'> & { builtin?: boolean })[] | undefined
): string {
  if (item.bot_id) {
    const bot = bots?.find((candidate) => candidate.bot_id === item.bot_id);
    return botMarkSlug(bot ?? { bot_id: item.bot_id });
  }
  return item.agent_name ? botMarkSlug({ bot_id: item.agent_name }) : 'mykortix';
}

/** The translation key of a kind's short label (`bots.needsYou.kind.*`); unknown kinds read as a question. */
export function needsYouKindKey(kind: string): `bots.needsYou.kind.${NeedsYouKind}` {
  const known = (NEEDS_YOU_KIND_ORDER as readonly string[]).includes(kind) ? (kind as NeedsYouKind) : 'question';
  return `bots.needsYou.kind.${known}`;
}
