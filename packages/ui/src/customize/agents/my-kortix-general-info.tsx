'use client';

import { ApiError, listConnections } from '@kortix/sdk';
import { useWorkspaceApps, useWorkspaceSecrets } from '@kortix/sdk/react';
import {
  AppWindowIcon,
  CaretRightIcon,
  FolderSimpleIcon,
  KeyIcon,
  PlugsConnectedIcon,
} from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import type { ComponentType } from 'react';

import { useDriveAvailability, useDriveFolder, useProjectDrive } from '../../files/drives/use-drives';
import { useTranslations } from '../../i18n';
import { SettingsRowGroup } from '../../primitives/settings-row';
import { SettingsSubsectionHeader } from '../../primitives/settings-subsection-header';
import { Skeleton } from '../../primitives/skeleton';
import { UiLink as Link } from '../../providers/ui-provider';
import { settingsSectionHref } from '../../workspace/admin/simple-settings';

interface ReachRow {
  key: 'connectedAccounts' | 'apps' | 'files' | 'keys';
  icon: ComponentType<{ className?: string }>;
  href: string;
  loading: boolean;
  count: number | null;
}

/**
 * Top of My Kortix's General settings (`kortix_v2_ux` on): a plain-word
 * explanation of how My Kortix works as you, followed by a live list of what
 * it can reach right now (connected accounts, apps, files, keys). Each row
 * links to its workspace settings section. Uses the standard settings card
 * rhythm (`SettingsRowGroup` with `sm:-mx-4`, 16px inside padding), with no
 * alert box and no badge.
 */
export function MyKortixGeneralInfo({ projectId }: { projectId: string }) {
  const t = useTranslations('botPage.myKortix');

  const connectionsQuery = useQuery({
    queryKey: ['connections', projectId],
    queryFn: () => listConnections(projectId),
    staleTime: 30_000,
    retry: false,
  });
  const appsQuery = useWorkspaceApps(projectId);
  const secretsQuery = useWorkspaceSecrets(projectId);
  const driveAvailability = useDriveAvailability(projectId);
  const driveQuery = useProjectDrive(projectId, driveAvailability.enabled);
  const driveId = driveQuery.data?.driveId ?? null;
  const rootFolderQuery = useDriveFolder(driveAvailability.enabled ? driveId : null, '/');

  const connectedAccountsCount = connectionsQuery.isSuccess
    ? connectionsQuery.data.connections.filter(
        (connection) =>
          connection.usable !== false &&
          connection.status !== 'revoked' &&
          connection.authorized !== false,
      ).length
    : null;

  const appsCount = appsQuery.isSuccess ? appsQuery.data.length : null;
  const keysCount = secretsQuery.isSuccess ? secretsQuery.data.items.length : null;

  const filesLoading =
    driveAvailability.isLoading ||
    (driveAvailability.enabled && (driveQuery.isPending || (!!driveId && rootFolderQuery.isPending)));
  const rootFolderMissing =
    rootFolderQuery.error instanceof ApiError && rootFolderQuery.error.status === 404;
  const filesCount = !driveAvailability.enabled
    ? 0
    : rootFolderMissing
      ? 0
      : rootFolderQuery.isSuccess
        ? rootFolderQuery.data.entries.length
        : driveQuery.isSuccess && !driveId
          ? 0
          : null;

  const rows: readonly ReachRow[] = [
    {
      key: 'connectedAccounts',
      icon: PlugsConnectedIcon,
      href: settingsSectionHref(projectId, 'connectors', { all: '1' }),
      loading: connectionsQuery.isPending,
      count: connectedAccountsCount,
    },
    {
      key: 'apps',
      icon: AppWindowIcon,
      href: settingsSectionHref(projectId, 'apps'),
      loading: appsQuery.isPending,
      count: appsCount,
    },
    {
      key: 'files',
      icon: FolderSimpleIcon,
      href: driveAvailability.enabled
        ? settingsSectionHref(projectId, 'drives')
        : settingsSectionHref(projectId, 'repo'),
      loading: filesLoading,
      count: filesCount,
    },
    {
      key: 'keys',
      icon: KeyIcon,
      href: settingsSectionHref(projectId, 'secrets'),
      loading: secretsQuery.isPending,
      count: keysCount,
    },
  ];

  return (
    <div className="flex flex-col gap-8" data-testid="my-kortix-general-info">
      <section className="space-y-3">
        <SettingsSubsectionHeader title={t('aboutTitle')} />
        <SettingsRowGroup>
          <div className="space-y-1.5 px-4 py-3 text-sm leading-relaxed text-pretty">
            <p className="text-foreground font-medium">{t('title')}</p>
            <p className="text-muted-foreground">{t('worksAsYou')}</p>
            <p className="text-muted-foreground">{t('showsAsYou')}</p>
            <p className="text-muted-foreground">{t('personalOnly')}</p>
          </div>
        </SettingsRowGroup>
      </section>

      <section className="space-y-3" data-testid="my-kortix-reach">
        <SettingsSubsectionHeader title={t('reachTitle')} />
        <SettingsRowGroup>
          {rows.map(({ key, icon: Icon, href, loading, count }) => (
            <Link
              key={key}
              href={href}
              className="hover:bg-hover focus-visible:ring-ring duration-fast flex items-center justify-between gap-6 px-4 py-3 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset"
            >
              <span className="flex min-w-0 flex-1 items-center gap-3">
                <span className="flex h-5 w-6 shrink-0 items-center justify-center">
                  <Icon aria-hidden className="text-muted-foreground size-4" />
                </span>
                <span className="text-foreground min-w-0 truncate text-sm font-medium">
                  {t(`reach.${key}`)}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-2">
                {loading ? (
                  <Skeleton className="h-4 w-8 rounded-md py-0" />
                ) : count === 0 ? null : (
                  <span className="text-muted-foreground text-sm tabular-nums">
                    {count === null ? '—' : count.toLocaleString()}
                  </span>
                )}
                <CaretRightIcon aria-hidden className="text-muted-foreground size-4 shrink-0" />
              </span>
            </Link>
          ))}
        </SettingsRowGroup>
      </section>
    </div>
  );
}
