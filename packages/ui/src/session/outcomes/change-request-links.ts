/**
 * The change requests an agent's reply links to: a Review link carries the
 * item as `id=cr:<cr_id>` (`/inbox?view=review&id=cr:…`, `/review?id=cr:…`),
 * the colon often percent-encoded,
 * and a session link carries it as `cr=<cr_id>` (`/sessions/<id>?cr=…`). In first-seen order, each once, at most
 * `MAX_LINKED_CHANGE_REQUESTS`: a reply that lists many is a report, not a
 * decision, and a card per link would bury it.
 */
export const MAX_LINKED_CHANGE_REQUESTS = 3;

const CR_LINK = /(?:[?&]id=cr(?::|%3A)|\/sessions\/[^\s/?#]+\?cr=)([A-Za-z0-9_-]+)/gi;

export function linkedChangeRequestIds(text: string | null | undefined): string[] {
  if (!text) return [];
  const ids = new Set<string>();
  for (const match of text.matchAll(CR_LINK)) {
    ids.add(match[1]!);
    if (ids.size === MAX_LINKED_CHANGE_REQUESTS) break;
  }
  return [...ids];
}
