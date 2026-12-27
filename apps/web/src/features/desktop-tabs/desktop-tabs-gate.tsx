'use client';

import { isDesktop } from '@kortix/ui/internal/lib/desktop';
import { useUserPreferencesStore } from '@kortix/ui/internal/stores/user-preferences-store';
import { usePathname } from 'next/navigation';
import { Component, type ReactNode } from 'react';
import { EMPTY_PROJECT_TABS, useDesktopTabsStore } from './desktop-tabs-store';
import { stripVisible } from './tab-route';

/**
 * Whether this project's window draws the tab strip: the desktop shell, with
 * the person's Tabs preference on (Settings > Preferences, on by default since
 * the `desktop_tabs` flag graduated on 2026-12-15). Off, the title bar is the
 * one it was before tabs, and the saved tabs stay for when it is on again.
 */
export function useDesktopTabsEnabled(): boolean {
  const preferred = useUserPreferencesStore((s) => s.preferences.desktopTabs !== false);
  return isDesktop() && preferred;
}

/**
 * Whether the strip shows, for the shell: the same synchronous rule the strip
 * uses (`stripVisible`), from the store and the current path, so the shell's
 * title-band layout and the strip switch in the same render without pulling
 * `DesktopTabStrip` (and `Reorder` from `motion/react`) into web bundles.
 */
export function useDesktopTabsVisible(projectId: string): boolean {
  const path = usePathname() ?? '';
  const tabs = useDesktopTabsStore((s) => s.byProject[projectId]?.tabs ?? EMPTY_PROJECT_TABS.tabs);
  return stripVisible(tabs, path, projectId);
}

/**
 * `<html data-kx-desktop-tabs-mounted>`: the strip is mounted, so it owns the
 * tab shortcuts and links go to tabs. Code that is no React child of the strip
 * reads it at the moment it acts (`desktopTabsMounted()`): the web session-tab
 * shortcuts, the sidebar's artifact list, the Apps page.
 */
export const MOUNTED_ATTRIBUTE = 'data-kx-desktop-tabs-mounted';

/**
 * On the sidebar's Customize link (packages/ui, project-nav-items.tsx): the
 * way into Workspace settings that names no section of its own. The strip
 * sends it to the settings tab you were last in.
 */
export const SETTINGS_ENTRY_ATTRIBUTE = 'data-kx-settings-entry';

export function desktopTabsMounted(): boolean {
  return typeof document !== 'undefined' && document.documentElement.hasAttribute(MOUNTED_ATTRIBUTE);
}

/**
 * A render error in the strip must never take the project shell down. It
 * unmounts the strip: the window falls back to the title bar it had before
 * tabs, and the page keeps working.
 */
export class DesktopTabsBoundary extends Component<
  { children: ReactNode; onError: () => void },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error('[desktop-tabs] the tab strip failed and was turned off for this window', error);
    this.props.onError();
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}
