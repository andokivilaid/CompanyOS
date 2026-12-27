'use client';

import { useSyncExternalStore } from 'react';

/** The Agents a person took out of the panel's list, per workspace; kept in localStorage. */
const HIDDEN_KEY = 'kortix:rail-agents-hidden:v1';
const NONE: readonly string[] = [];
let hidden: Record<string, readonly string[]> | null = null;
const hiddenListeners = new Set<() => void>();

function readHidden(): Record<string, readonly string[]> {
  if (hidden) return hidden;
  hidden = {};
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(HIDDEN_KEY) ?? 'null') as unknown;
    if (raw && typeof raw === 'object') {
      for (const [projectId, ids] of Object.entries(raw as Record<string, unknown>)) {
        if (Array.isArray(ids)) hidden[projectId] = ids.filter((id): id is string => typeof id === 'string');
      }
    }
  } catch {
    // Unreadable storage: every Agent shows.
  }
  return hidden;
}

/** Show or hide one Agent in the panel's list. */
export function setBotRailAgentShown(projectId: string, botId: string, shown: boolean) {
  const current = readHidden()[projectId] ?? NONE;
  const next = shown ? current.filter((id) => id !== botId) : current.includes(botId) ? current : [...current, botId];
  hidden = { ...readHidden(), [projectId]: next };
  try {
    globalThis.localStorage?.setItem(HIDDEN_KEY, JSON.stringify(hidden));
  } catch {
    // Storage full or blocked: the choice still applies until reload.
  }
  for (const listener of hiddenListeners) listener();
}

function subscribeHidden(listener: () => void) {
  hiddenListeners.add(listener);
  return () => void hiddenListeners.delete(listener);
}

/** The ids of the Agents hidden from the panel's list in this workspace. */
export function useBotRailHiddenAgents(projectId: string): readonly string[] {
  return useSyncExternalStore(
    subscribeHidden,
    () => readHidden()[projectId] ?? NONE,
    () => NONE,
  );
}

/** How the panel lists the Agents: their order, which states show, and the row size. */
export type BotRailSort = 'updated' | 'name';
export type BotRailStatus = 'all' | 'needs_you' | 'unread' | 'working';
export interface BotRailView {
  sort: BotRailSort;
  status: BotRailStatus;
  /** One line per Agent: a small mark and the name, no preview. */
  compact: boolean;
}

/** The Agents panel's view, one for this browser; kept in localStorage. */
const VIEW_KEY = 'kortix:rail-agents-view:v1';
const DEFAULT_VIEW: BotRailView = { sort: 'updated', status: 'all', compact: false };
let view: BotRailView | null = null;
const viewListeners = new Set<() => void>();

function readView(): BotRailView {
  if (view) return view;
  view = DEFAULT_VIEW;
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(VIEW_KEY) ?? 'null') as Partial<BotRailView> | null;
    if (raw && typeof raw === 'object') {
      view = {
        sort: raw.sort === 'name' ? 'name' : 'updated',
        status: raw.status === 'working' || raw.status === 'needs_you' || raw.status === 'unread' ? raw.status : 'all',
        compact: raw.compact === true,
      };
    }
  } catch {
    // Unreadable storage: the default view.
  }
  return view;
}

export function setBotRailView(change: Partial<BotRailView>) {
  view = { ...readView(), ...change };
  try {
    globalThis.localStorage?.setItem(VIEW_KEY, JSON.stringify(view));
  } catch {
    // Storage full or blocked: the choice still applies until reload.
  }
  for (const listener of viewListeners) listener();
}

function subscribeView(listener: () => void) {
  viewListeners.add(listener);
  return () => void viewListeners.delete(listener);
}

export function useBotRailView(): BotRailView {
  return useSyncExternalStore(subscribeView, readView, () => DEFAULT_VIEW);
}
