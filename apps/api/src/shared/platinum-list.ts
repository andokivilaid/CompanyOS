/**
 * Listing sandboxes on Platinum without loading its database.
 *
 * Platinum's `GET /v1/sandboxes` pages by offset (it has no cursor) and, with
 * `paginated=true`, counts every row of the org that matches for EACH page.
 * On the Kortix Dev org (18,330 live sandboxes, 2026-12-07) whole-list walks
 * of that shape took 14-77 s a page and were most of Platinum Prod's database
 * IO. So a listing here:
 * - never asks for the total: the bare-array answer, and a walk ends at the
 *   first page shorter than a full one;
 * - names one state, the narrowest the caller needs (the running set is a
 *   handful of boxes; stopped and archived are thousands);
 * - lists one control plane's own region (`regions=local`): a merged list makes
 *   the home control plane fetch every earlier page from each peer again.
 */
import { platinumHomeOrigin, platinumJson, platinumRegionControlPlane } from './platinum';
import { platinumUsRegion } from './platinum-region';

/** Platinum's largest list page. */
export const PLATINUM_LIST_PAGE = 200;

/** The control planes whose regions hold this deployment's boxes: home, and the US region's when it is configured. */
export function platinumListOrigins(): Array<{ name: string; origin?: string }> {
  const region = platinumUsRegion();
  const origin = region ? platinumRegionControlPlane(region) : null;
  // A PLATINUM_API_URL that already is the region's control plane reads it as home.
  const away = region && origin && origin !== platinumHomeOrigin() ? [{ name: region, origin }] : [];
  return [{ name: 'home' }, ...away];
}

/** Every sandbox in `state` of one control plane's own region (`origin`; absent: home), at most `maxPages` pages. */
export async function listPlatinumSandboxesInState<T extends { id?: string | null }>(input: {
  state: string;
  origin?: string;
  maxPages: number;
}): Promise<T[]> {
  const rows = new Map<string, T>();
  for (let page = 0; page < input.maxPages; page++) {
    const query = new URLSearchParams({
      limit: String(PLATINUM_LIST_PAGE),
      offset: String(page * PLATINUM_LIST_PAGE),
      state: input.state,
      regions: 'local',
    });
    const body = await platinumJson<T[] | { rows?: T[] }>(`/v1/sandboxes?${query}`, {}, input.origin);
    const pageRows = Array.isArray(body) ? body : (body?.rows ?? []);
    // Newest first: a box created mid-walk shifts the pages, so one can repeat.
    for (const row of pageRows) if (row?.id) rows.set(row.id, row);
    if (pageRows.length < PLATINUM_LIST_PAGE) break;
  }
  return [...rows.values()];
}
