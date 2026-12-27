'use client';

import { lazy, Suspense, useMemo } from 'react';

import { railGroups, railItemForTab } from '@kortix/ui/customize/settings/rail';
import { SettingsRailCopyProvider, type SettingsRailChromeCopy } from '@kortix/ui/customize/settings/rail-copy-context';
import type { SettingsTab } from '@kortix/ui/customize/settings/settings-tabs';

import { SettingsRowsSkeleton } from '@kortix/ui/customize/shared/capability-skeleton';
import { SkeletonText } from '@kortix/ui/skeleton';

import { useTranslations as useI18nTranslations } from '@/i18n/use-translations';
import { SettingsTabPane } from './settings-tab-pane';
import { AppearanceBeforeDensityContext } from './tabs/appearance-slot';

/** The Preferences rows (Language, Reduce motion) under Appearance: one chunk, loaded with the page. */
const PreferencesRows = lazy(() =>
  import('./tabs/preferences-tab').then((m) => ({ default: () => <m.PreferencesTab embedded /> })),
);

/**
 * One Preferences pane on the settings page: the Personal
 * rows of `/workspaces/<id>/settings/<section>`. It mounts
 * the pane (`SettingsTabPane`) with the translated rail copy its heading,
 * description and Docs button read.
 * The page title comes from the rail row (`SettingsPageTitleProvider`).
 */
export function WorkspacePersonalPane({
  projectId,
  accountId,
  tab,
}: {
  /** Absent only on the account page of a person with no workspace. */
  projectId?: string;
  accountId: string | undefined;
  tab: SettingsTab;
}) {
  const tSettingsRail = useI18nTranslations('settings.rail');
  const translate = useMemo(() => (key: string) => tSettingsRail(key as never), [tSettingsRail]);
  const groups = useMemo(() => railGroups(translate), [translate]);
  const docs = tSettingsRail('docs');
  const chrome = useMemo<SettingsRailChromeCopy>(() => ({ docs }), [docs]);
  const item = railItemForTab(tab, translate);
  if (!item) return null;
  return (
    <SettingsRailCopyProvider groups={groups} chrome={chrome}>
      {/* Appearance carries the Preferences rows (Language, Reduce motion) above
          Conversation density: the settings page has no Preferences row, and no
          keyboard shortcuts. */}
      <AppearanceBeforeDensityContext.Provider
        value={
          tab === 'appearance' ? (
            <Suspense
              fallback={
                // The rows' frame: their heading, then three keyline rows.
                <div className="space-y-3" aria-hidden>
                  <SkeletonText className="text-sm" barClassName="w-36" />
                  <SettingsRowsSkeleton rows={3} />
                </div>
              }
            >
              <PreferencesRows />
            </Suspense>
          ) : null
        }
      >
        <SettingsTabPane item={item} projectId={projectId} accountId={accountId} />
      </AppearanceBeforeDensityContext.Provider>
    </SettingsRailCopyProvider>
  );
}
