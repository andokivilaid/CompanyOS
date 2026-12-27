'use client';

import { Button } from '@kortix/ui/button';
// Leaf modules, never `customize/agents/agent-page`: that module is the whole
// agent editor, and this screen is also the project-wide `/apps` route.
import { appGrantRows } from '@kortix/ui/customize/agents/agent-apps-grant';
import { type AccessItem, AccessList } from '@kortix/ui/customize/shared/access-list';
import {
  type AgentGrant,
  GrantModeTabs,
  withCatalog,
  grantOrphans,
  plainGrantSwitch,
  type ResourceScope,
} from '@kortix/ui/customize/shared/agent-resource-scope';
import { CapabilityPageShell } from '@kortix/ui/customize/shared/capability-page-shell';
import { useLoadReveal } from '@kortix/ui/customize/shared/capability-skeleton';
import { SettingsListSkeleton, SkeletonBar, SkeletonSwitch } from '@kortix/ui/customize/shared/settings-list-skeleton';
import { SettingsEmpty } from '@kortix/ui/settings-row';
import { errorToast } from '@kortix/ui/toast';

import { ErrorState } from '@kortix/ui/error-state';
import { PROJECT_ACTIONS, useProjectCan } from '@kortix/ui/workspace';
import { useTranslations } from '@/i18n/use-translations';

import { useDebounce } from '@kortix/ui';
import { createAppAccessSession, listApps, type App } from '@kortix/sdk';
import { contract, qk, useProjectApps } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { Kbd } from '@kortix/ui/kbd';
import { AppWindowIcon } from '@phosphor-icons/react';

import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';

import { AppIcon, appStatus } from '@kortix/ui/apps';
const AppDetailModal = dynamic(
  () => import('./app-detail').then((m) => m.AppDetailModal),
  { ssr: false },
);
import { useDesktopTabsEnabled } from '@/features/desktop-tabs/desktop-tabs-gate';
import { LibraryView } from './library-view';
export { DEPLOYMENT_COPY, deployNotice, appHost } from '@kortix/ui/apps';
export { AppPreview, AppPreviewOverlay, PREVIEW_SPINNER_DELAY_MS, scheduleSlowPreview, PREVIEW_VIEWPORT_WIDTH, PREVIEW_VIEWPORT_HEIGHT, PREVIEW_TILE_ASPECT, previewScale } from '@kortix/ui/apps';
export { APP_GRID_CONTAINER, APP_GRID_DEFAULT_COLUMNS, APP_GRID_COLUMN_OPTIONS, APP_GRID_COLUMN_ORDER, APP_GRID_COLUMNS_STORAGE_KEY, parseAppGridColumns, type AppGridColumns } from './app-density';

/**
 * `/workspaces/<id>/artifacts`: the project's artifacts on a page of their own, with their folders
 * and a tab per kind. Apps stay on `/apps`.
 */
export function ArtifactsView({ projectId }: { projectId: string }) {
  const apps = useProjectApps(projectId);
  const canWrite = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_WRITE).allowed === true;
  const canAdmin = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_ADMIN).allowed === true;
  // Slides and a sheet start a session that makes them.
  const canCreate = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_SESSION_START).allowed === true;
  const router = useRouter();
  return (
    <LibraryView
      section="artifacts"
      projectId={projectId}
      apps={apps}
      onOpenApp={(appId) => router.push(`/workspaces/${projectId}/apps?app=${encodeURIComponent(appId)}`)}
      canWrite={canWrite}
      canAdmin={canAdmin}
      canCreate={canCreate}
    />
  );
}

/**
 * The Apps screen in two variants (the agent editor's resource-page contract,
 * `packages/ui/src/customize/shared/agent-resource-scope.tsx`):
 *
 *  - `global` (default): `/workspaces/<id>/apps`, the project's library
 *    (`LibraryView`): its Apps and its artifacts in one gallery, by kind and
 *    in folders.
 *  - `agent`: the project's Apps on one agent's page, inside the agent
 *    editor's pane: one list, drawn like its Skills. Each App carries a
 *    switch that grants it to the agent (`agents.<name>.apps`, by slug),
 *    driven by `grant`; the All · Specific · None tabs set the mode.
 *
 * Both open an App's detail here: `?app=<id or slug>` on arrival (the links
 * the CLI prints and trigger runs use), and `?open_app=<id>` opens the App
 * itself.
 */
export function AppsView({
  projectId,
  surface = { kind: 'global' },
  grant,
  needsAppRead = false,
}: {
  projectId: string;
  surface?: ResourceScope;
  /** Required in `agent` scope: the agent's `apps` grant. */
  grant?: AgentGrant;
  /** Agent scope: the agent's Kortix permissions lack `project.app.read`. */
  needsAppRead?: boolean;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tAgentApps = useTranslations('agentApps');
  const tAgentScope = useTranslations('agentScope');
  const agentGrant = surface.kind === 'agent' ? grant : undefined;
  const apps = useProjectApps(projectId);
  const searchParams = useSearchParams();
  // Apps own their leaves — the routes assert project.app.write for policy and
  // shape changes and project.app.deploy for anything that changes what the
  // public hostname serves. Gating on a broader settings leaf let a custom role
  // that granted Apps still render read-only, and one that revoked Apps still
  // render the controls.
  const canWrite = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_WRITE).allowed === true;
  const canDeploy = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_DEPLOY).allowed === true;
  // Exec, a volume restore or destroy: project.app.admin.
  const canAdmin = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_ADMIN).allowed === true;
  // Create opens `/apps/new`, whose composer starts a session.
  const canCreate = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_SESSION_START).allowed === true;
  // Which App the detail modal is showing. Held by id, not by object, so a
  // refetch (a lifecycle toggle, a rollback) re-renders the modal against the
  // fresh row instead of a stale copy captured at click time. `?app=<id>`
  // opens one on arrival: the links the CLI prints and the retired
  // `/backends/<id>` routes land here.
  const [openAppId, setOpenAppId] = useState<string | null>(() => searchParams.get('app'));
  // An App opens in its tab only where there are tabs (desktop, Tabs preference on).
  const inlineApp = useDesktopTabsEnabled();
  // A link to `?app=<id>` followed while this page is open (the sidebar Apps
  // card) does not remount it, so the initializer above never sees it. Only a
  // new id opens: the mirror below writes the same key back, and removing it
  // on close is not a request to open anything.
  const requestedAppId = searchParams.get('app');
  useEffect(() => {
    if (requestedAppId) setOpenAppId(requestedAppId);
  }, [requestedAppId]);
  // Agent scope: the Apps a session of this agent deployed lead the list.
  const agentName = surface.kind === 'agent' ? surface.agentName : null;
  const mine = useQuery({
    queryKey: [...qk.project.apps(projectId), 'made-by', agentName ?? ''],
    queryFn: () => listApps(projectId, { madeByAgent: agentName! }),
    enabled: !!agentGrant && !!agentName,
    ...contract('inventory'),
  });
  const mineSlugs = new Set((mine.data ?? []).map((app) => app.slug));
  const loading = apps.isLoading || (!!agentGrant && mine.isLoading);
  const reveal = useLoadReveal(loading);
  // `?app=` takes the id or the slug: a trigger run links to its App by slug.
  const openApp = apps.data?.find((item) => item.app_id === openAppId)
    ?? apps.data?.find((item) => item.slug === openAppId)
    ?? null;
  // `?event=<id>`: the App's log opens on that one event (a trigger run's link).
  const focusEventId = searchParams.get('event');
  // Agent scope: one switch per App in every mode, like every Access view: turning one off
  // under All keeps the rest (`plainGrantSwitch`). The grant stores slugs (`appGrantRows`).
  // An App every agent can open needs no grant, so it says that in place of a switch that does nothing.
  const grantNeeded = new Set(appGrantRows(apps.data).filter((r) => r.needsGrant).map((r) => r.id));
  const grantSwitch = agentGrant?.set
    ? plainGrantSwitch(agentGrant.value, (apps.data ?? []).map((item) => item.slug), agentGrant.set)
    : null;
  const appRow = (app: App): AccessItem => ({
    id: app.slug,
    title: app.name,
    leading: <AppIcon app={app} className="size-5" />,
    description: [appStatus(app, tI18nComplete).label, mineSlugs.has(app.slug) ? tAgentApps('madeByAgent') : null].filter(Boolean).join(' · '),
    onOpen: () => setOpenAppId(app.app_id),
    ...(grantNeeded.has(app.slug) ? grantSwitch?.(app.slug) : { status: <span className="text-muted-foreground text-xs">{tAgentApps('everyAgent')}</span> }),
  });
  // Mirror the open App into `?app=` so a reload or a copied link reopens it.
  // Debounced so a fast open/close writes one history entry, not two.
  // `replaceState` touches only the `app` key and does not re-run the route.
  const { debouncedValue: urlAppId } = useDebounce(openAppId, 200);
  useEffect(() => {
    const url = new URL(window.location.href);
    if ((url.searchParams.get('app') ?? null) === urlAppId) return;
    if (urlAppId) url.searchParams.set('app', urlAppId);
    else {
      url.searchParams.delete('app');
      url.searchParams.delete('event');
    }
    window.history.replaceState(window.history.state, '', url);
  }, [urlAppId]);

  useEffect(() => {
    const target = searchParams.get('open_app');
    if (!target || !apps.data) return;
    const app = apps.data.find((item) => item.app_id === target);
    if (!app) return;
    void createAppAccessSession(projectId, app.app_id)
      .then((session) => window.location.replace(session.url))
      .catch((error) =>
        errorToast(error instanceof Error ? error.message : tI18nComplete.raw('texta68c25790cbe')),
      );
  }, [apps.data, projectId, searchParams, tI18nComplete]);

  const detail = (inline: boolean) =>
    openApp ? (
      <AppDetailModal
        key={openApp.app_id}
        projectId={projectId}
        app={openApp}
        canWrite={canWrite}
        canDeploy={canDeploy}
        canAdmin={canAdmin}
        focusEventId={focusEventId}
        open
        inline={inline || undefined}
        onOpenChange={(next) => {
          if (!next) setOpenAppId(null);
        }}
      />
    ) : null;

  // Desktop: an open App takes the page, in its tab under the tab strip, with
  // the sidebar beside it, instead of a sheet over the whole window. Close
  // returns to the library in the same tab.
  if (!agentGrant) {
    const appTab = !!openApp && inlineApp;
    return (
      <>
        <LibraryView
          hidden={appTab}
          projectId={projectId}
          apps={apps}
          onOpenApp={setOpenAppId}
          canWrite={canWrite}
          canAdmin={canAdmin}
          canCreate={canCreate}
        />
        {detail(appTab)}
      </>
    );
  }

  // Granted slugs with no App behind them (deleted, or renamed) close the list, so the grant can be taken back.
  const missing = apps.data ? grantOrphans(agentGrant.value, apps.data.map((app) => app.slug)) : [];
  const own = (app: App) => (mineSlugs.has(app.slug) ? 0 : 1);
  const rows: AccessItem[] = [
    ...[...(apps.data ?? [])].sort((a, b) => own(a) - own(b) || a.name.localeCompare(b.name)).map(appRow),
    ...missing.map((slug) => ({
      id: slug,
      leading: <AppWindowIcon aria-hidden className="text-muted-foreground size-5 shrink-0" />,
      description: tI18nComplete.raw('textfecc36d012be'),
      checked: agentGrant.isGranted(slug),
      disabled: agentGrant.mode !== 'specific',
      onCheckedChange: () => agentGrant.toggle(slug),
    })),
  ];
  // Inside the agent editor's pane: the capability shell is the scroller and
  // the heading, the grant mode its control.
  return (
    <CapabilityPageShell
      title={tI18nComplete.raw('text89dd748442c1')}
      description={tAgentApps('description')}
      filters={<GrantModeTabs grant={withCatalog(agentGrant, (apps.data ?? []).map((item) => item.slug))} label={tAgentScope('appsAccess')} />}
    >
      {needsAppRead ? (
        <p className="text-muted-foreground text-sm text-pretty">
          {tAgentApps.rich('grantNote', { code: (chunks) => <Kbd className="font-mono">{chunks}</Kbd> })}
        </p>
      ) : null}
      {loading ? (
        <SettingsListSkeleton rows={4} dense line leading={<SkeletonBar className="size-5 rounded-sm" />} control={<SkeletonSwitch />} />
      ) : apps.isError ? (
        <ErrorState
          size="sm"
          title={tI18nComplete.raw('text17168ad2af4a')}
          description={apps.error?.message}
          action={
            <Button variant="outline" onClick={() => void apps.refetch()}>
              {tI18nComplete.raw('text942087cc2d41')}
            </Button>
          }
        />
      ) : rows.length > 0 ? (
        <div className={reveal}>
          <AccessList items={rows} />
        </div>
      ) : (
        <SettingsEmpty>{tAgentApps('emptyTitle')}</SettingsEmpty>
      )}
      {detail(false)}
    </CapabilityPageShell>
  );
}
