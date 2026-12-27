/**
 * The fields every stored tab shares: a channel's or a Space's tab
 * (`SpaceTabSchema`, index.ts) and an Agent page's tab (`BotTabSchema`,
 * bots.ts). Each tab list after Chat holds at most {@link SPACE_TABS_MAX}
 * tabs. A tab is `{ id, title, kind, ref }`; the kinds are each list's own.
 */
import { z } from 'zod';

/** At most this many stored tabs per list (Chat not counted). */
export const SPACE_TABS_MAX = 20;
export const SPACE_TAB_TITLE_MAX = 60;

/** Stable: the client's key for the tab. 1–64 of `A-Za-z0-9_-`. */
export const TabIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const TabTitleSchema = z.string().trim().min(1).max(SPACE_TAB_TITLE_MAX);
/** What the tab shows; each kind says what its `ref` names. */
export const TabRefSchema = z.string().trim().min(1).max(2_048);

/** A refinement for a tab list: every `id` once. */
export function uniqueTabIds(tabs: readonly { id: string }[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  tabs.forEach((tab, index) => {
    if (seen.has(tab.id)) ctx.addIssue({ code: 'custom', path: [index, 'id'], message: `Tab id "${tab.id}" is in the list twice.` });
    seen.add(tab.id);
  });
}
