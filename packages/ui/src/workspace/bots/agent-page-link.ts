import { parseArtifactUrl } from '@kortix/sdk';

import { isChangeRequestLink } from '../../markdown/change-request-link';
import { onKortix, parseSessionLink } from '../../markdown/session-link';
import { itemTab, type PanelSection, type PanelTab } from './bot-panel-tabs';

const WORKSPACE_PATH = /^(?:\/(?:en|de|es|fr|it|ja|pt|sr|zh))?\/(?:workspaces|projects)\/([0-9a-f-]{36})\/([a-z]+)(?:\/([^/]+))?\/?$/i;
/** The workspace pages whose whole list is a section of the panel. */
const LISTS: Readonly<Record<string, PanelSection>> = { review: 'review', goals: 'goals', apps: 'apps', artifacts: 'artifacts', tasks: 'tasks' };

/**
 * The tab of the Agent's panel a link opens, or null when it keeps its own page: another workspace, another
 * site, or a page the panel cannot show whole (one approval, one task, settings) (pure). `label` names a new tab.
 */
export function agentPageTarget(href: string, projectId: string, label: string): PanelTab | null {
  const own = (id: string | null | undefined) => id?.toLowerCase() === projectId.toLowerCase();
  // It opens over the page, on every page (`WorkspaceChangeRequest`).
  if (isChangeRequestLink(href)) return null;
  const session = parseSessionLink(href);
  if (session) return own(session.projectId) ? itemTab({ kind: 'session', id: session.sessionId, title: label, page: true }) : null;
  let url: URL;
  try {
    url = new URL(href, 'https://kortix.com');
  } catch {
    return null;
  }
  const match = onKortix(href, url) ? WORKSPACE_PATH.exec(url.pathname) : null;
  if (!match || !own(match[1])) return null;
  const page = match[2]!.toLowerCase();
  const id = match[3] ? decode(match[3]) : null;
  if (match[3] && !id) return null;
  if (page === 'artifacts' && id) return parseArtifactUrl(url.href) ? itemTab({ kind: 'artifact', id, title: label }) : null;
  if (page === 'goals' && id) return itemTab({ kind: 'goal', id, title: label });
  if (id) return null;
  const app = page === 'apps' ? url.searchParams.get('app') : null;
  if (app) return itemTab({ kind: 'app', id: app, title: label });
  const section = LISTS[page];
  // A query picks something of that page (one approval, one task): the panel's list would lose it.
  return section && !url.search ? { key: section } : null;
}

/**
 * What a clicked link opens on the Agent's page, from where it stands (`data-agent-links`): the `chat`, or a list
 * of what `waits` on the person. A waiting session is answered on its own page, so there it keeps its link.
 * A link outside both, or marked `data-no-panel`, is not this page's to open.
 */
export function agentLinkTarget(link: Element, projectId: string): PanelTab | null {
  const place = link.closest('[data-agent-links]')?.getAttribute('data-agent-links');
  const href = link.getAttribute('href');
  if (!place || !href || link.hasAttribute('data-no-panel')) return null;
  const target = agentPageTarget(href, projectId, link.textContent?.trim() || href);
  return place === 'waits' && target?.item?.kind === 'session' ? null : target;
}

function decode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}
