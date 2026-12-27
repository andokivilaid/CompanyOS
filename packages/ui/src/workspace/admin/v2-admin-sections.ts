/**
 * Workspace settings under `kortix_v2_ux`: the agent-level sections leave
 * the workspace and live on each Agent's own pages (`agent-sections.ts`).
 * Their rows are not listed, and their old addresses open the Agents list,
 * or one Agent's page when the address names one. Pure.
 */

import { agentEditorLocationOf, MERGED_EDITOR_ROW, type AgentEditorRow } from '../../customize/agents/agent-tabs';
import {
  parseProjectAdminSection,
  RETIRED_SECTIONS,
  type ProjectAdminSectionKey,
} from '../../customize/project-settings/project-admin-sections';
import { uiRoutes } from '../../lib/routes';
import { agentSettingsHref } from '../bots/agent-sections';
import { botIdForAgentChat } from '../bots/bot-nav-model';

/**
 * The Workspace settings sections an Agent's pages own with `kortix_v2_ux` on.
 * Connectors is one: an Agent's Connections pane connects a new account and
 * opens the full catalog (`agent-connections.tsx`, Add connection). Skills
 * stay: the workspace's library is a page of its own.
 */
export const V2_HIDDEN_ADMIN_SECTIONS = [
  'agents',
  'triggers',
  'events',
  'connectors',
] as const satisfies readonly ProjectAdminSectionKey[];

const HIDDEN: ReadonlySet<string> = new Set(V2_HIDDEN_ADMIN_SECTIONS);

/** True when `kortix_v2_ux` on removes this section from Workspace settings. */
export function isV2HiddenAdminSection(key: ProjectAdminSectionKey): boolean {
  return HIDDEN.has(key);
}

/** The query words the old agent page used to name its row. The new page names it by path. */
const ROW_WORDS = ['tab', 'view', 'section'];

/**
 * Where an old `/admin/<section>[/<detail>]` address goes with `kortix_v2_ux`
 * on. Null when the section stays in Workspace settings, or when the host
 * maps no Agent pages.
 *
 *   /admin/<section>, no query     → the Agents list (Agents, Triggers,
 *                                    Events, Connectors, retired)
 *   /admin/<section>?<any query>   → stays (an OAuth return, `?custom=1`,
 *                                    `?event=`, `?id=`, `?all=1`), in the
 *                                    section's unlisted pane
 *   /admin/<section>/<detail>      → stays, except below Agents:
 *   /admin/agents/<name>?tab=<row> → that Agent's page for the row, when the
 *                                    Agent is a Bot (a primary agent)
 *
 * A legacy `/admin?section=<section>` names no segment and stays.
 *
 * `isBot` says whether `<name>` is in the Bot roster. Only `false` keeps the
 * address: a subagent has no Bot page, so its editor stays here. Undefined
 * (the roster still loads) answers the Bot page; the caller waits for the
 * roster before it moves.
 */
export function v2AdminRedirectHref(
  projectId: string,
  section: string | undefined,
  detail: string | undefined,
  search: URLSearchParams,
  isBot?: boolean,
): string | null {
  if (!section) return null;
  const key = parseProjectAdminSection(section);
  const retired = RETIRED_SECTIONS.includes(section);
  if (!retired && (!key || !isV2HiddenAdminSection(key))) return null;
  // Only the bare root moves. Any query or a page below the section (a
  // connector, an OAuth return, one trigger or event, the full agent
  // catalog) stays here and opens in the section's pane, unlisted.
  if (!detail) return search.toString() ? null : (uiRoutes().bots?.(projectId) ?? null);
  if (key !== 'agents') return null;
  if (isBot === false) return null;

  // One Agent: the row its old `?view=`, `?tab=` or `?section=` named, else its settings dialog on General.
  const location =
    agentEditorLocationOf(search.get('view')) ??
    agentEditorLocationOf(search.get('tab')) ??
    agentEditorLocationOf(search.get('section'));
  const merged = location ? MERGED_EDITOR_ROW[location.row] : undefined;
  const row: AgentEditorRow | undefined = merged?.row ?? location?.row;
  // Apps renders only on the agent page: the settings dialog links out to it, so it stays.
  if (row === 'apps') return null;
  // The sub-section the old link named (`view=drives`) rides along as the new `?view=`.
  const focus = location?.focus ?? merged?.focus;
  // My Kortix's legacy name (`meta`) has its Bot page under its Bot id.
  const botId = botIdForAgentChat(detail) ?? detail;
  const base = agentSettingsHref(projectId, botId, row, focus);
  if (!base) return null;
  // Every other word (a connector's `grant` and `level`) rides along.
  const rest = new URLSearchParams(search.toString());
  for (const word of ROW_WORDS) rest.delete(word);
  const tail = rest.toString();
  if (!tail) return base;
  return `${base}${base.includes('?') ? '&' : '?'}${tail}`;
}

/**
 * Whether the agent `/admin/agents/<name>` names is a Bot: in the roster
 * `useBots` reads. Every primary agent is a Bot; a subagent is not.
 * Undefined while the roster is unknown (`bots` undefined). Pure.
 */
export function v2AgentIsBot(
  name: string | undefined,
  bots: readonly { bot_id: string }[] | undefined,
): boolean | undefined {
  if (!name || !bots) return undefined;
  const botId = botIdForAgentChat(name);
  return bots.some((bot) => bot.bot_id === botId);
}

/**
 * Whether `/admin/agents/<name>` moves to the Agent's pages: the agent is a
 * Bot and the caller may configure it (`bot.access.configure`, the rule of
 * `canOpenAgentEditorDialog`). A viewer who may not configure it keeps the
 * agent page here: the Bot page cannot open its settings dialog for them.
 * Undefined while the roster is unknown. Pure.
 */
export function v2AgentPageMoves(
  name: string | undefined,
  bots: readonly { bot_id: string; access: { configure: boolean } }[] | undefined,
): boolean | undefined {
  if (!name || !bots) return undefined;
  const botId = botIdForAgentChat(name);
  return bots.some((bot) => bot.bot_id === botId && bot.access.configure);
}

/**
 * With `kortix_v2_ux` on, the Agents group keeps only workspace-wide rows
 * (Models, Skills, Apps) once Agents move to their own pages. Those
 * rows join the Workspace group, so no group is left with one row. Pure.
 */
export function foldV2AgentsGroup<G extends { id: string; rows: readonly unknown[] }>(groups: readonly G[]): G[] {
  const agents = groups.find((group) => group.id === 'agents');
  const workspace = groups.find((group) => group.id === 'workspace');
  if (!agents || !workspace || agents.rows.length === 0) return [...groups];
  return groups
    .filter((group) => group !== agents)
    .map((group) => (group === workspace ? { ...group, rows: [...group.rows, ...agents.rows] } : group));
}
