/**
 * An Agent's own addresses (`kortix_v2_ux`): its chat, and its chat with the
 * agent editor dialog open on one row. The sidebar lists three rows under the
 * open Agent (Triggers, Folders, Connections); each opens that row of the
 * dialog, the one the chat header's gear opens.
 *
 *   /agent/<id>                    → the chat
 *   /agent/<id>?settings=<row>     → the chat with the agent editor dialog open on <row>
 *   /agent/<id>/<section>          → an old section page address: it opens the dialog on its row
 *
 * Workspace Customize no longer lists Agents, Skills, Triggers or Connectors
 * with the flag on: they live here, one Agent at a time. Pure.
 */

import { uiRoutes } from '../../lib/routes';
import {
  agentEditorLocationOf,
  MERGED_EDITOR_ROW,
  type AgentEditorFocus,
  type AgentEditorRow,
} from '../../customize/agents/agent-tabs';

export const AGENT_SECTIONS = ['automations', 'knowledge', 'connections'] as const;
export type AgentSection = (typeof AGENT_SECTIONS)[number];

/** The editor row each section opens in the settings dialog. */
export const AGENT_SECTION_ROW = {
  automations: 'triggers',
  knowledge: 'files',
  connections: 'connections',
} as const satisfies Record<AgentSection, AgentEditorRow>;

/** The query word that opens the agent editor dialog over the chat. */
export const AGENT_SETTINGS_PARAM = 'settings';

export function isAgentSection(value: string | null | undefined): value is AgentSection {
  return !!value && (AGENT_SECTIONS as readonly string[]).includes(value);
}

/** The sections a viewer gets, in sidebar order: only those whose row the viewer may open. */
export function agentSectionsFor(rows: readonly AgentEditorRow[]): AgentSection[] {
  return AGENT_SECTIONS.filter((section) => rows.includes(AGENT_SECTION_ROW[section]));
}

/** The address of an Agent's chat. Null when the host maps no Bot pages. */
export function agentChatHref(projectId: string, botId: string): string | null {
  return uiRoutes().bots?.(projectId, botId) ?? null;
}

/**
 * The Agent's chat with the settings dialog open on `row` (General by default).
 * `focus` names the sub-section the row scrolls to (`?view=`).
 */
export function agentSettingsHref(
  projectId: string,
  botId: string,
  row: AgentEditorRow = 'general',
  focus?: AgentEditorFocus,
): string | null {
  const base = agentChatHref(projectId, botId);
  if (!base) return null;
  const href = `${base}?${AGENT_SETTINGS_PARAM}=${encodeURIComponent(row)}`;
  return focus ? `${href}&view=${encodeURIComponent(focus)}` : href;
}

/**
 * The sub-section a `?view=` word names inside the settings dialog; undefined:
 * none or unknown. A word whose row the dialog folds into another
 * (`commands` → Skills) names that row's section.
 */
export function agentSettingsFocusOf(word: string | null | undefined): AgentEditorFocus | undefined {
  const location = agentEditorLocationOf(word);
  if (!location) return undefined;
  return location.focus ?? MERGED_EDITOR_ROW[location.row]?.focus;
}

/** The editor row a `?settings=` word names (old tab words too); null: none or unknown. */
export function agentSettingsRowOf(word: string | null | undefined): AgentEditorRow | null {
  const location = agentEditorLocationOf(word);
  if (!location) return null;
  return MERGED_EDITOR_ROW[location.row]?.row ?? location.row;
}
