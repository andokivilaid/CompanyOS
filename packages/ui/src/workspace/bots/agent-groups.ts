'use client';

import { useMemo, useSyncExternalStore } from 'react';

import { layoutEdited, readLayoutKey, subscribeLayout, writeLayoutKey } from './agent-layout-local';

/**
 * A person's own sections in the sidebar's Agents list, per workspace. This
 * browser keeps them, as their pins (`bot-pins.ts`), and `agent-layout-sync.ts`
 * brings both to the person's other devices.
 *
 * The list reads top to bottom: the Agents above everything (`TOP_GROUP`), then
 * each heading with the Agents under it, then the Agents in none ("Other
 * agents"). Inside each stretch the chosen Sort decides the order.
 *
 * Every section has a name: a nameless entry of an older version is dropped and
 * its Agents go back to "Other agents".
 */
export interface AgentGroup {
  id: string;
  name: string;
  folded: boolean;
  agents: string[];
}

/** The entry that holds the Agents put above the first heading. It draws no heading. */
export const TOP_GROUP = 'top';

type ListedAgent = { bot_id: string; builtin?: boolean };
export interface PlacedAgents<T extends ListedAgent> {
  lead: T[];
  groups: { group: AgentGroup; bots: T[] }[];
  rest: T[];
}

const NONE = '[]';
const storageKey = (projectId: string) => `kortix:agent-groups:v1:${projectId}`;
/** Whether "Other agents", the Agents in no section, is folded. */
const restKey = (projectId: string) => `kortix:agent-groups-rest-folded:v1:${projectId}`;

export function parseAgentGroups(raw: string): AgentGroup[] {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const groups = value.flatMap((entry: Partial<AgentGroup> | null) => {
      if (!entry || typeof entry.id !== 'string') return [];
      const name = typeof entry.name === 'string' && entry.id !== TOP_GROUP ? entry.name : '';
      if (!name && entry.id !== TOP_GROUP) return [];
      // An Agent is in one section: the first one that lists it.
      const agents = (Array.isArray(entry.agents) ? entry.agents : []).filter(
        (id): id is string => typeof id === 'string' && !seen.has(id) && !!seen.add(id),
      );
      return [{ id: entry.id, name, folded: entry.folded === true && name !== '', agents }];
    });
    return headingsOf(groups).length > 0 ? groups : [];
  } catch {
    return [];
  }
}

/** The entries that draw a heading: every one but the top. */
export const headingsOf = (groups: readonly AgentGroup[]) => groups.filter((group) => group.id !== TOP_GROUP);

/** Put an Agent under a heading, above all of them (`TOP_GROUP`), or in none (`null`). */
export function fileAgent(groups: readonly AgentGroup[], botId: string, groupId: string | null): AgentGroup[] {
  const all =
    groupId === TOP_GROUP && !groups.some((group) => group.id === TOP_GROUP)
      ? [{ id: TOP_GROUP, name: '', folded: false, agents: [] }, ...groups]
      : groups;
  return all.map((group) => {
    const rest = group.agents.filter((id) => id !== botId);
    return { ...group, agents: group.id === groupId ? [...rest, botId] : rest };
  });
}

/** Move a section to the place of another. */
export function moveGroupOnto(groups: readonly AgentGroup[], id: string, ontoId: string): AgentGroup[] {
  const from = groups.findIndex((group) => group.id === id);
  const to = groups.findIndex((group) => group.id === ontoId);
  if (from < 0 || to < 0 || from === to) return [...groups];
  const next = [...groups];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

/**
 * Where each Agent draws. `lead`: the Agents put at the top, and My Kortix and
 * the pinned Agents unless the person filed them. `rest`: the Agents in none.
 * Each list keeps the order of `bots`, pinned first. With no sections,
 * everything is `rest`.
 */
export function placeAgents<T extends ListedAgent>(
  bots: readonly T[],
  groups: readonly AgentGroup[],
  pinned: readonly string[],
): PlacedAgents<T> {
  const headings = headingsOf(groups);
  if (headings.length === 0) return { lead: [], groups: [], rest: [...bots] };
  const home = new Map(groups.flatMap((group) => group.agents.map((id) => [id, group.id] as const)));
  const placeOf = (bot: T) =>
    home.get(bot.bot_id) ?? (bot.builtin === true || pinned.includes(bot.bot_id) ? TOP_GROUP : null);
  const at = (place: string | null) => bots.filter((bot) => placeOf(bot) === place);
  return {
    lead: at(TOP_GROUP),
    groups: headings.map((group) => ({ group, bots: at(group.id) })),
    rest: at(null),
  };
}

/** Take a section away: its Agents go back to "Other agents". */
export function removeSection(groups: readonly AgentGroup[], id: string): AgentGroup[] {
  const next = groups.filter((group) => group.id !== id);
  return headingsOf(next).length > 0 ? next : [];
}

export const readAgentGroups = (projectId: string) => parseAgentGroups(readLayoutKey(storageKey(projectId)) ?? NONE);

/** Keep `groups` in this browser. A no-op when it has them already, so nothing draws again. */
export function writeAgentGroups(projectId: string, groups: readonly AgentGroup[]) {
  const raw = JSON.stringify(groups);
  if (raw !== JSON.stringify(readAgentGroups(projectId))) writeLayoutKey(storageKey(projectId), raw);
}

const withoutFolds = (groups: readonly AgentGroup[]) => JSON.stringify(groups.map((group) => ({ ...group, folded: false })));

/** The person's change of their sections. A fold stays on this device; the rest follows them (`agent-layout-sync.ts`). */
export function updateAgentGroups(projectId: string, change: (groups: AgentGroup[]) => AgentGroup[]) {
  const apply = () => writeAgentGroups(projectId, change(readAgentGroups(projectId)));
  const before = withoutFolds(readAgentGroups(projectId));
  apply();
  if (withoutFolds(readAgentGroups(projectId)) !== before) layoutEdited(projectId, apply);
}

export function useAgentGroups(projectId: string): AgentGroup[] {
  const raw = useSyncExternalStore(subscribeLayout, () => readLayoutKey(storageKey(projectId)) ?? NONE, () => NONE);
  return useMemo(() => parseAgentGroups(raw), [raw]);
}

/** Whether "Other agents" is folded, and the change of it. */
export function useRestFolded(projectId: string): [boolean, (folded: boolean) => void] {
  const folded = useSyncExternalStore(subscribeLayout, () => readLayoutKey(restKey(projectId)) === '1', () => false);
  return [folded, (next) => writeLayoutKey(restKey(projectId), next ? '1' : '0')];
}
