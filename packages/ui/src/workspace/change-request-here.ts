import { parseChangeRequestLink } from '../markdown/change-request-link';
import { parseSessionLink } from '../markdown/session-link';

/**
 * The change request a link opens over the page at `pathname`, or null when the link keeps its own way (pure):
 * another workspace's request, and the two pages that show a request themselves, Review and the link's own session.
 */
export function changeRequestToOpenHere(href: string, projectId: string, pathname: string): string | null {
  const cr = parseChangeRequestLink(href);
  if (!cr || cr.projectId !== projectId.toLowerCase()) return null;
  if (/\/(?:workspaces|projects)\/[^/]+\/review\/?$/.test(pathname)) return null;
  const here = parseSessionLink(pathname)?.sessionId;
  return here && here === parseSessionLink(href)?.sessionId ? null : cr.crId;
}
