/**
 * Session links (`kortix.com/workspaces/<projectId>/sessions/<sessionId>`).
 *
 * The web page of a session (`sessionWebUrl` in `lib/kortix-web.ts`) is
 * claimed as a universal link (the web AASA file, Android `intentFilters`).
 * The web workspace id is the project id, so `app/+native-intent.ts` opens
 * the link like a tapped push notification: the project, then the session.
 *
 * Pure: no React Native imports, so bun tests run it directly.
 */
import { KORTIX_LINK_HOSTS, URL_PARTS } from '@/lib/share-link';

/** `/workspaces/<projectId>/sessions/<sessionId>`, optional trailing slash. */
const SESSION_PATH = /^\/workspaces\/([^/]+)\/sessions\/([^/]+)\/?$/;

/** Project and session ids: letters, digits, `-` and `_` only. */
const PLAIN_ID = /^[A-Za-z0-9_-]+$/;

export interface SessionLink {
  projectId: string;
  sessionId: string;
}

/** A web workspace page on a Kortix host (`/workspaces/…`): the app claims these paths, but only a session link has a screen. */
export function isWorkspaceWebUrl(url: string): boolean {
  const match = URL_PARTS.exec(url.trim());
  return !!match && match[1].toLowerCase() === 'https' && KORTIX_LINK_HOSTS.has(match[2].toLowerCase()) && /^\/workspaces(\/|$)/.test(match[3]);
}

/** The project and session in a session link, or null for any other URL. */
export function sessionLinkFromUrl(url: string): SessionLink | null {
  const match = URL_PARTS.exec(url.trim());
  if (!match) return null;
  const scheme = match[1].toLowerCase();
  const authority = match[2].toLowerCase();
  let path = match[3];
  if (scheme === 'https') {
    if (!KORTIX_LINK_HOSTS.has(authority)) return null;
  } else if (scheme === 'kortix') {
    if (authority === 'workspaces') path = `/workspaces${path}`;
    else if (authority !== '') return null;
  } else {
    return null;
  }
  const parts = SESSION_PATH.exec(path);
  if (!parts) return null;
  let projectId: string;
  let sessionId: string;
  try {
    projectId = decodeURIComponent(parts[1]);
    sessionId = decodeURIComponent(parts[2]);
  } catch {
    return null;
  }
  // The ids go into API request paths: checked after decoding, so no encoded
  // separator (`%2F`, `%3F`, `%23`) or dot segment becomes path syntax.
  if (!PLAIN_ID.test(projectId) || !PLAIN_ID.test(sessionId)) return null;
  return { projectId, sessionId };
}
