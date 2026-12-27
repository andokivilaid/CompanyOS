'use client';

import { lazy, Suspense, type ComponentType, type ReactNode } from 'react';

import { SettingsPageHeader, SettingsSectionHeader, useSettingsPageTitle } from '@kortix/ui/settings-section-header';
import { SkeletonText } from '@kortix/ui/skeleton';
import { SettingsRowsSkeleton } from '@kortix/ui/customize/shared/capability-skeleton';
import { withStaleChunkRecovery } from '@kortix/ui/internal/lib/chunk-reload';
import type { SettingsTab } from '@kortix/ui/customize/settings/settings-tabs';
import type { RailItem } from '@kortix/ui/customize/settings/type';

function lazyTab<M, P extends object>(
  load: () => Promise<M>,
  pick: (mod: M) => ComponentType<P>,
): { Component: ComponentType<P>; preload: () => Promise<void> } {
  let Resolved: ComponentType<P> | null = null;
  const loadModule = () =>
    load().then((mod) => {
      const Comp = pick(mod);
      Resolved = Comp;
      return { default: Comp };
    });
  const Lazy = lazy(withStaleChunkRecovery(loadModule));
  function LazyTab(props: P) {
    if (Resolved) return <Resolved {...props} />;
    return (
      <Suspense fallback={<SettingsTabFallback />}>
        <Lazy {...props} />
      </Suspense>
    );
  }
  return {
    Component: LazyTab,
    preload: async () => {
      if (Resolved) return;
      await loadModule();
    },
  };
}

const appearanceTab = lazyTab(
  () => import('./tabs/appearance-tab'),
  (m) => m.AppearanceTab,
);
const computerTab = lazyTab(
  () => import('./tabs/computer-tab'),
  (m) => m.ComputerTab,
);
const mcpTab = lazyTab(
  () => import('./tabs/mcp-tab'),
  (m) => m.McpTab,
);
const preferencesTab = lazyTab(
  () => import('./tabs/preferences-tab'),
  (m) => m.PreferencesTab,
);
const profileTab = lazyTab(
  () => import('./tabs/profile-tab'),
  (m) => m.ProfileTab,
);
const securityTab = lazyTab(
  () => import('./tabs/security-tab'),
  (m) => m.SecurityTab,
);
const sessionsTab = lazyTab(
  () => import('./tabs/sessions-tab'),
  (m) => m.SessionsTab,
);
const tokensTab = lazyTab(
  () => import('@kortix/ui/customize/settings/tabs/tokens-tab'),
  (m) => m.TokensTab,
);
const chromeTab = lazyTab(
  () => import('@kortix/ui/customize/settings/tabs/chrome-connections-tab'),
  (m) => m.ChromeConnectionsTab,
);

const AppearanceTab = appearanceTab.Component;
const ComputerTab = computerTab.Component;
const McpTab = mcpTab.Component;
const PreferencesTab = preferencesTab.Component;
const ProfileTab = profileTab.Component;
const SecurityTab = securityTab.Component;
const SessionsTab = sessionsTab.Component;
const TokensTab = tokensTab.Component;
const ChromeConnectionsTab = chromeTab.Component;

const TAB_PRELOADERS: Partial<Record<SettingsTab, () => Promise<void>>> = {
  profile: profileTab.preload,
  security: securityTab.preload,
  appearance: appearanceTab.preload,
  sessions: sessionsTab.preload,
  preferences: preferencesTab.preload,
  chrome: chromeTab.preload,
  'personal-keys': tokensTab.preload,
  mcp: mcpTab.preload,
  computer: computerTab.preload,
};

/** Load one pane's chunk ahead of its first render. */
export async function preloadSettingsTab(tab: SettingsTab): Promise<void> {
  await TAB_PRELOADERS[tab]?.();
}

/**
 * A pane's chunk is loading: its header and one keyline card of rows, the
 * shape every Personal pane opens on. On the settings page the fallback draws
 * the page's own header (its title, the tab strip it claims, a subtitle bar):
 * without it the page drew only the strip, and the title vanished while a
 * tab's code loaded.
 */
function SettingsTabFallback() {
  const pageTitle = useSettingsPageTitle();
  if (pageTitle) {
    return (
      <div className="mx-auto w-full max-w-2xl space-y-6" aria-busy>
        <SettingsPageHeader
          title={pageTitle}
          description={
            <span
              aria-hidden
              className="bg-primary/10 inline-block h-3.5 w-72 max-w-full animate-pulse rounded-md align-middle motion-reduce:animate-none"
            />
          }
        />
        <SettingsRowsSkeleton rows={3} />
      </div>
    );
  }
  return (
    <div className="mx-auto w-full max-w-2xl space-y-8" aria-hidden>
      <div className="space-y-1">
        <SkeletonText className="text-xl" barClassName="w-40" />
        <SkeletonText className="text-sm" barClassName="w-72 max-w-full" />
      </div>
      <SettingsRowsSkeleton rows={3} />
    </div>
  );
}

/** One Personal pane of the settings page. Only `computer` names the project it starts from. */
export function SettingsTabPane({
  item,
  projectId,
  accountId,
}: {
  item: RailItem;
  projectId: string | undefined;
  accountId: string | undefined;
}) {
  const panes: Partial<Record<SettingsTab, () => ReactNode>> = {
    profile: () => <ProfileTab />,
    security: () => <SecurityTab />,
    appearance: () => <AppearanceTab />,
    sessions: () => <SessionsTab />,
    preferences: () => <PreferencesTab />,
    chrome: () => <ChromeConnectionsTab />,
    'personal-keys': () => <TokensTab accountId={accountId} personal />,
    mcp: () => <McpTab />,
    computer: () => (projectId ? <ComputerTab projectId={projectId} /> : null),
  };
  const pane = panes[item.tab];
  if (pane) return pane();

  // A tab with no pane here renders its own name, never an empty page.
  return (
    <div className="p-6">
      <SettingsSectionHeader title={item.label} />
    </div>
  );
}
