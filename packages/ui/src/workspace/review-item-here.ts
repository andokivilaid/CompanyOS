import { REVIEW_PATH } from '../markdown/change-request-link';
import { onKortix } from '../markdown/session-link';

const ITEM_ID = /^(?:call:.+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

/**
 * The review item a link names (`/review?id=<uuid>`, `/review?id=call:<id>`),
 * or null (pure). A change request (`cr:`) and a session's question
 * (`question:`) have surfaces of their own.
 */
export function parseReviewItemLink(href: string): { projectId: string; itemId: string } | null {
  let url: URL;
  try {
    url = new URL(href, 'https://kortix.com');
  } catch {
    return null;
  }
  const review = REVIEW_PATH.exec(url.pathname);
  const itemId = url.searchParams.get('id');
  if (!review || !itemId || !ITEM_ID.test(itemId) || !onKortix(href, url)) return null;
  return { projectId: review[1]!.toLowerCase(), itemId };
}

/** The review item a link opens over the page at `pathname`, or null when the link keeps its own way: another workspace's, or Review itself (pure). */
export function reviewItemToOpenHere(href: string, projectId: string, pathname: string): string | null {
  const item = parseReviewItemLink(href);
  if (!item || item.projectId !== projectId.toLowerCase()) return null;
  return REVIEW_PATH.test(pathname) ? null : item.itemId;
}
