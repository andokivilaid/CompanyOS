'use client';

import type { Bot } from '@kortix/sdk';
import { createContext, useContext } from 'react';
import { create } from 'zustand';

import type { AgentEditorRow } from '../../customize/agents/agent-editor-dialog';
import type { AgentPins } from './agent-pins';
import type { PanelSection, PanelTab } from './bot-panel-tabs';
import type { BotChatSessionRef } from './use-bot-browser';

/** What every part of an Agent's panel needs: whose panel it is, and how to open things in it. */
export interface AgentPanel {
  projectId: string;
  bot: Bot;
  /** The slug the workspace files things under (`Artifact.agent`, `App.display.agent`). */
  agentName: string;
  /** The Agent keeps a Drive folder of its own. */
  folder: boolean;
  /** The sessions that work for this chat. */
  sessions: readonly BotChatSessionRef[];
  /** Shows a tab: in the new-tab page's place, or at the end. */
  open: (tab: PanelTab) => void;
  /** What the Agent keeps in its header, for every member. */
  pins: AgentPins;
  /** Opens the Agent's settings on one row. Absent: the viewer may not change this Agent. */
  openSettings?: (row: AgentEditorRow) => void;
}

const AgentPanelContext = createContext<AgentPanel | null>(null);
export const AgentPanelProvider = AgentPanelContext.Provider;

export function useAgentPanel(): AgentPanel {
  const panel = useContext(AgentPanelContext);
  if (!panel) throw new Error('useAgentPanel: no AgentPanelProvider');
  return panel;
}

/** Whose things a list shows: this Agent's, or every Agent's. */
export type PanelScope = 'agent' | 'all';
/** How a person looks at one list. Kept while the page is open, so another tab and back changes nothing. */
interface PanelView {
  scope: PanelScope;
  query: string;
  /** The chosen filter option; `all`: none. */
  filter: string;
}
const START_VIEW: PanelView = { scope: 'agent', query: '', filter: 'all' };

const usePanelViews = create<{ views: Readonly<Record<string, PanelView>> }>(() => ({ views: {} }));

export function usePanelView(section: PanelSection) {
  const { projectId, bot } = useAgentPanel();
  const key = `${projectId}:${bot.bot_id}:${section}`;
  const view = usePanelViews((state) => state.views[key]) ?? START_VIEW;
  const set = (next: Partial<PanelView>) => usePanelViews.setState((state) => ({ views: { ...state.views, [key]: { ...(state.views[key] ?? START_VIEW), ...next } } }));
  /** A search or a filter hides something: an empty list then says so. */
  const narrowed = view.query.trim() !== '' || view.filter !== 'all';
  return { ...view, needle: view.query.trim().toLowerCase(), narrowed, set, clear: () => set({ query: '', filter: 'all' }) };
}
