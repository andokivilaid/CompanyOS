'use client';

import { useCallback, useMemo, useSyncExternalStore } from 'react';

import { layoutEdited, readLayoutKey, subscribeLayout, writeLayoutKey } from './agent-layout-local';

/**
 * A person's own pins for Agents, per workspace. This browser keeps them, and
 * `agent-layout-sync.ts` brings them to the person's other devices:
 *
 * - `top`: the Agents listed first in the Agents panel, in pin order.
 * - `rail`: the Agents shown as their own button on the left icon rail.
 */
export type BotPinKind = 'top' | 'rail';

type BotPinState = Record<BotPinKind, string[]>;

const EMPTY = '{"top":[],"rail":[]}';
const storageKey = (projectId: string) => `kortix:bot-pins:v1:${projectId}`;

const readRaw = (projectId: string) => readLayoutKey(storageKey(projectId)) ?? EMPTY;

function parse(raw: string): BotPinState {
  try {
    const value = JSON.parse(raw) as Partial<Record<BotPinKind, unknown>>;
    const ids = (list: unknown) =>
      Array.isArray(list) ? [...new Set(list.filter((id): id is string => typeof id === 'string'))] : [];
    return { top: ids(value.top), rail: ids(value.rail) };
  } catch {
    return { top: [], rail: [] };
  }
}

export const readBotPins = (projectId: string) => parse(readRaw(projectId));

/** Keep `pins` in this browser. A no-op when it has them already. */
export function writeBotPins(projectId: string, pins: BotPinState) {
  const raw = JSON.stringify({ top: pins.top, rail: pins.rail });
  if (raw !== JSON.stringify(readBotPins(projectId))) writeLayoutKey(storageKey(projectId), raw);
}

export function useBotPins(projectId: string): BotPinState & {
  toggle: (kind: BotPinKind, botId: string) => void;
} {
  const raw = useSyncExternalStore(subscribeLayout, () => readRaw(projectId), () => EMPTY);
  const state = useMemo(() => parse(raw), [raw]);
  const toggle = useCallback(
    (kind: BotPinKind, botId: string) => {
      const pin = !readBotPins(projectId)[kind].includes(botId);
      const apply = () => {
        const now = readBotPins(projectId);
        const others = now[kind].filter((id) => id !== botId);
        writeBotPins(projectId, { ...now, [kind]: pin ? [...others, botId] : others });
      };
      apply();
      layoutEdited(projectId, apply);
    },
    [projectId],
  );
  return { ...state, toggle };
}

/** `items` with the pinned ids first, in pin order; the rest keep their order. Pure. */
export function pinnedFirst<T extends { bot_id: string }>(items: readonly T[], pinned: readonly string[]): T[] {
  if (pinned.length === 0) return [...items];
  const rank = new Map(pinned.map((id, index) => [id, index]));
  const head = items.filter((item) => rank.has(item.bot_id)).sort((a, b) => rank.get(a.bot_id)! - rank.get(b.bot_id)!);
  return [...head, ...items.filter((item) => !rank.has(item.bot_id))];
}
