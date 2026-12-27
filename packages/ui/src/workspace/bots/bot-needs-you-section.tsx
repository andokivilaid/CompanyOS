'use client';

import type { NeedsYouItem } from '@kortix/sdk';

import { uiRoutes } from '../../lib/routes';
import { needsYouPath } from './bot-nav-model';

/** The API's address of an Agent's page in an item's `href` (`/bot/<slug>`). The web page is `/agent/<slug>`. */
const WIRE_AGENT_PAGE = /^\/bot\/([^/?#]+)$/;

/**
 * The web path of an item, or null when its `href` is not an app path. An
 * item that links an Agent's page (`/bot/<slug>`, the value the API and older
 * apps share) opens that Agent's page at its web address.
 */
export function needsYouHref(projectId: string, item: Pick<NeedsYouItem, 'href'>): string | null {
  const agent = WIRE_AGENT_PAGE.exec(item.href);
  if (agent) {
    const slug = safeDecode(agent[1]!);
    if (slug) return uiRoutes().bots?.(projectId, slug) ?? null;
  }
  return needsYouPath(uiRoutes().project(projectId), item.href);
}

function safeDecode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}
