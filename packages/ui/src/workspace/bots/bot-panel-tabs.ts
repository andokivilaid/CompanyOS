import { create } from 'zustand';
import { persist } from 'zustand/middleware';

import { fileOwnerScope, type FileOwner } from '../../internal/stores/file-preview-store';
import type { ChatSidePanelTarget } from '../../internal/stores/chat-side-panel-store';

/** The sections of the Agent page's right panel, in the order the new-tab page lists them. */
export const PANEL_SECTIONS = ['artifacts', 'apps', 'tasks', 'browser', 'review', 'drive', 'goals', 'triggers', 'skills', 'connectors', 'terminal'] as const;
export type PanelSection = (typeof PANEL_SECTIONS)[number];
/** The tabs an Agent starts with; the new-tab page adds the rest. Review opens from its own button in the Agent's header. */
const START_SECTIONS: readonly PanelSection[] = ['artifacts', 'apps', 'tasks'];
/** The key of the new-tab page: at most one is open. */
export const NEW_TAB = 'new';

/** One open thing, in a tab of its own. `id` of an artifact, an App and a goal is its own id. */
export type PanelItem =
  | { kind: 'artifact'; id: string; title: string; /** Its address, when it is not one of this workspace's (a public link). */ url?: string }
  | { kind: 'app'; id: string; title: string }
  | { kind: 'goal'; id: string; title: string }
  | { kind: 'file'; path: string; title: string; /** The session whose computer holds it. Absent: a Drive file. */ owner?: FileOwner }
  | { kind: 'session'; id: string; title: string; /** Opened by a link to its page: the tab names it and links the page. */ page?: boolean };

/** A tab of the panel: the new-tab page, a section, or one open thing. */
export type PanelTab = { key: string; item?: PanelItem };

export interface PanelTabs {
  tabs: readonly PanelTab[];
  active: string;
}

const isSection = (key: string): key is PanelSection => (PANEL_SECTIONS as readonly string[]).includes(key);
/** The section a tab shows; null: the new-tab page, or one open thing. */
export const tabSection = (tab: PanelTab): PanelSection | null => (!tab.item && isSection(tab.key) ? tab.key : null);

const ITEM_KINDS: ReadonlySet<string> = new Set<PanelItem['kind']>(['artifact', 'app', 'goal', 'file', 'session']);
/** The tab of one open thing: the same thing is always the same tab (pure). */
export function itemTab(item: PanelItem): PanelTab {
  const ref = item.kind === 'file' ? `${item.owner ? `${fileOwnerScope(item.owner)}:` : ''}${item.path}` : item.id;
  return { key: `${item.kind}:${ref}`, item };
}

/** An Agent's panel before anyone changes it. */
export const START_TABS: PanelTabs = { tabs: START_SECTIONS.map((key) => ({ key })), active: 'artifacts' };

/** `tab` shown (pure). Not open yet: it takes the new-tab page's place when that is on screen, else the end. */
export function withTab(state: PanelTabs, tab: PanelTab): PanelTabs {
  const onNew = state.active === NEW_TAB && tab.key !== NEW_TAB;
  const open = state.tabs.some((kept) => kept.key === tab.key);
  const tabs = open
    ? state.tabs.map((kept) => (kept.key === tab.key ? { ...kept, ...tab } : kept)).filter((kept) => !(onNew && kept.key === NEW_TAB))
    : onNew
      ? state.tabs.map((kept) => (kept.key === NEW_TAB ? tab : kept))
      : [...state.tabs, tab];
  return { tabs, active: tab.key };
}

/** The tab closed (pure). The one after it, else the one before, takes its place. Closing the last opens the new-tab page. */
export function withoutTab(state: PanelTabs, key: string): PanelTabs {
  const at = state.tabs.findIndex((tab) => tab.key === key);
  if (at < 0) return state;
  const tabs = state.tabs.filter((tab) => tab.key !== key);
  if (tabs.length === 0) return { tabs: [{ key: NEW_TAB }], active: NEW_TAB };
  return { tabs, active: state.active === key ? (tabs[at] ?? tabs[at - 1]!).key : state.active };
}

/** The stored tabs this version still knows, each once; the start tabs when none is left (pure). */
export function knownTabs(stored: unknown): PanelTabs {
  const saved = stored as Partial<PanelTabs> | null | undefined;
  const seen = new Set<string>();
  const tabs = (Array.isArray(saved?.tabs) ? (saved.tabs as Array<PanelTab | null>) : []).filter((tab): tab is PanelTab => {
    if (!tab || typeof tab.key !== 'string' || seen.has(tab.key)) return false;
    if (tab.item ? !ITEM_KINDS.has(tab.item.kind) || typeof tab.item.title !== 'string' : tab.key !== NEW_TAB && !isSection(tab.key)) return false;
    seen.add(tab.key);
    return true;
  });
  if (tabs.length === 0) return START_TABS;
  return { tabs, active: saved?.active && seen.has(saved.active) ? saved.active : tabs[0]!.key };
}

/** The Agent a panel belongs to, as the store's key. */
export const panelKey = (projectId: string, botId: string) => `${projectId}:${botId}`;

/** Before version 1 every panel started with a Review tab, now a button in the header: it leaves the kept tabs once (pure). */
export function withoutKeptReview(stored: unknown): { agents: Readonly<Record<string, PanelTabs>> } {
  const agents = (stored as { agents?: Record<string, unknown> } | undefined)?.agents ?? {};
  return { agents: Object.fromEntries(Object.entries(agents).map(([key, tabs]) => [key, withoutTab(knownTabs(tabs), 'review')])) };
}

/** Each Agent's open tabs, kept in this browser. */
export const useBotPanelTabs = create<{ agents: Readonly<Record<string, PanelTabs>> }>()(
  persist(() => ({ agents: {} as Readonly<Record<string, PanelTabs>> }), {
    name: 'kortix:agent-panel-tabs:v2',
    version: 1,
    migrate: withoutKeptReview,
    merge: (stored, current) => {
      const agents = (stored as { agents?: Record<string, unknown> } | undefined)?.agents;
      return agents && typeof agents === 'object' ? { agents: Object.fromEntries(Object.entries(agents).map(([key, tabs]) => [key, knownTabs(tabs)])) } : current;
    },
  }),
);

const change = (key: string, next: (state: PanelTabs) => PanelTabs) =>
  useBotPanelTabs.setState((state) => ({ agents: { ...state.agents, [key]: next(state.agents[key] ?? START_TABS) } }));

export const usePanelTabs = (key: string): PanelTabs => useBotPanelTabs((state) => state.agents[key]) ?? START_TABS;
export const openPanelTab = (key: string, tab: PanelTab) => change(key, (state) => withTab(state, tab));
export const closePanelTab = (key: string, tab: string) => change(key, (state) => withoutTab(state, tab));

/** The tab for what the chat opened: a file, an artifact or a session (pure). */
export function chatTargetTab(target: ChatSidePanelTarget, artifactId: (url: string) => string | null, artifactTitle: string): PanelTab {
  if (target.kind === 'session') return itemTab({ kind: 'session', id: target.sessionId, title: target.title });
  if (target.kind === 'file')
    return itemTab({ kind: 'file', path: target.path, title: target.path.replace(/\/+$/, '').split('/').pop() || target.path, ...(target.owner ? { owner: target.owner } : {}) });
  const id = artifactId(target.url);
  return itemTab(id ? { kind: 'artifact', id, title: artifactTitle } : { kind: 'artifact', id: target.url, url: target.url, title: artifactTitle });
}
