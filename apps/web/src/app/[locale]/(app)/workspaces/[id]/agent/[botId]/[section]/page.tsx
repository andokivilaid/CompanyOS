'use client';

import { notFound, redirect, useParams, useSearchParams } from 'next/navigation';

import { decodeSpaceSegment } from '@kortix/ui';
import {
  AGENT_SECTION_ROW,
  agentSettingsFocusOf,
  agentSettingsHref,
  agentSettingsRowOf,
  isAgentSection,
} from '@kortix/ui/workspace/bots/agent-sections';

/**
 * /workspaces/[id]/agent/[botId]/[section] — an old address (flag `kortix_v2_ux`).
 * The Agent's Triggers, Folders and Connections open in its settings dialog
 * over the chat, so /automations, /knowledge and /connections, and the old
 * /settings page, all open the chat with the dialog on their row
 * (`?settings=<row>`). Any `?view=` rides along.
 */
export default function BotSectionPage() {
  const { id, botId, section } = useParams<{ id: string; botId: string; section: string }>();
  const search = useSearchParams();
  const decoded = decodeSpaceSegment(botId);
  if (decoded === null) notFound();
  const view = search?.get('view');
  let href: string | null = null;
  if (section === 'settings') {
    // A view names the row more precisely than its tab (`?tab=access&view=secrets` is Secrets).
    const tab = search?.get('tab');
    const row = agentSettingsRowOf(view) ?? agentSettingsRowOf(tab) ?? undefined;
    href = agentSettingsHref(id, decoded, row, agentSettingsFocusOf(view) ?? agentSettingsFocusOf(tab));
  } else if (isAgentSection(section)) {
    href = agentSettingsHref(id, decoded, AGENT_SECTION_ROW[section], agentSettingsFocusOf(view));
  }
  if (!href) notFound();
  redirect(href);
}
