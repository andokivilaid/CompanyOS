'use client';

/**
 * A request to open settings on a tab.
 *
 * Any trigger inside a workspace (the workspace menu, Mod+, the command
 * palette, a toast) calls `openSettings(tab)`. `SettingsPanel`, mounted by the
 * project shell, answers it: it goes to `/workspaces/<id>/settings/<page>` and
 * closes the request. Where no project shell is mounted nothing answers, so
 * link to `/settings/<tab>` there.
 */

import { create } from 'zustand';

import {
  DEFAULT_SETTINGS_TAB,
  type SettingsTab,
} from '../../customize/settings/settings-tabs';

/** Sub-tab to land on inside the Members section when deep-linking there.
 *  "People" is the primary surface, so it's the default. Mirrors
 *  the legacy Customize store's `MembersTab` — kept as an independent declaration
 *  rather than an import, so the two stores stay decoupled while they coexist. */
export type MembersTab = 'people' | 'invite';

/**
 * `llmProvidersTab` on the legacy store has NO equivalent field here. Task 4
 * established that the merged `models` tab's internal sub-navigation
 * (Providers / Overview / Logs / Budgets / Keys / API) is separate LOCAL
 * state owned by whichever component renders that tab's content, not a rail
 * tab or a panel-store field — there is no `llm-*` id left once
 * `legacySectionRedirect` folds all of them into `models`.
 */
interface SettingsPanelOptions {
  /** When jumping to `members`, which sub-tab to open (e.g. straight to Invite). */
  membersTab?: MembersTab;
}

interface SettingsPanelState {
  open: boolean;
  /** The currently-shown tab. Persists between opens so reopening returns you
   *  to the last tab you were on. */
  tab: SettingsTab;
  /** Which sub-tab the Members tab should land on. Reset to "people" on every
   *  open unless a trigger explicitly asks otherwise (e.g. Invite). */
  membersTab: MembersTab;
  /** Open the overlay. Pass a tab to jump straight to it; omit to resume
   *  wherever you left off. */
  openSettings: (tab?: SettingsTab, opts?: SettingsPanelOptions) => void;
  setTab: (tab: SettingsTab) => void;
  close: () => void;
}

export const useSettingsPanelStore = create<SettingsPanelState>((set) => ({
  open: false,
  tab: DEFAULT_SETTINGS_TAB,
  membersTab: 'people',
  openSettings: (tab, opts) =>
    set((s) => ({
      open: true,
      tab: tab ?? s.tab,
      membersTab: opts?.membersTab ?? 'people',
    })),
  setTab: (tab) => set({ tab }),
  close: () => set({ open: false }),
}));
