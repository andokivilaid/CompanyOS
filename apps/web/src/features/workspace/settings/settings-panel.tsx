'use client';

/**
 * Opens the settings page for every `openSettings(tab)` request inside a
 * workspace (the workspace menu, Mod+, a toast, the command palette):
 * `/workspaces/<id>/settings/<page>`, on the tab the request named. It draws
 * nothing. Mounted by `project-shell.tsx`; outside a workspace, link to
 * `/settings/<tab>` (`settings-door.tsx`) instead.
 */

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

import {
  isSimpleSettingsPath,
  settingsSectionForOverlayTab,
  settingsSectionHref,
} from '@kortix/ui/workspace/admin/simple-settings';
import { useSettingsPanelStore } from '@kortix/ui/internal/stores/settings-panel-store';
import { useSettingsKeyboardShortcut } from './use-settings-shortcut';

export function SettingsPanel({ projectId }: { projectId: string }) {
  // Bound here, so the keystroke works on every surface that can answer it.
  useSettingsKeyboardShortcut();
  const router = useRouter();
  const open = useSettingsPanelStore((s) => s.open);

  useEffect(() => {
    if (!open) return;
    const { tab, close } = useSettingsPanelStore.getState();
    close();
    const href = settingsSectionHref(projectId, settingsSectionForOverlayTab(tab));
    // Already on the settings page: switch the section without a history entry per request.
    if (isSimpleSettingsPath(window.location.pathname)) router.replace(href);
    else router.push(href);
  }, [open, projectId, router]);

  return null;
}
