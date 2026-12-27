'use client';

import { listApps, type App } from '@kortix/sdk';
import { contract, qk, useAppAccess, useProjectApps } from '@kortix/sdk/react';
import { PlusIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import { AppIcon } from '../../apps/app-icon';
import { AppPreview } from '../../apps/app-preview';
import { appCan, appStatus, gridApps } from '../../apps/app-shared';
import { useLoadReveal } from '../../customize/shared/capability-skeleton';
import { useTranslations } from '../../i18n';
import { agentDisplayName } from '../../internal/components/agent-mark';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { InlineMeta } from '../../primitives/inline-meta';
import { useUiRouter } from '../../providers/ui-provider';
import { useAgentPanel, usePanelView } from './agent-panel-context';
import { GALLERY_PAGE, GalleryCard, PanelGallery } from './agent-panel-gallery';
import { PanelListEmpty, PanelListFailed, PanelToolbar } from './agent-panel-toolbar';
import { itemTab } from './bot-panel-tabs';

/** An Agent's Apps: those it owns and those its sessions deployed (pure). */
export function agentApps(apps: readonly App[], agentName: string, made: ReadonlySet<string>): App[] {
  return apps.filter((app) => app.display?.agent === agentName || made.has(app.app_id));
}

/** The Apps the viewer sees, and which of them are this Agent's. */
export function useAgentApps() {
  const { projectId, agentName } = useAgentPanel();
  const canAdmin = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_ADMIN).allowed === true;
  const all = useProjectApps(projectId);
  const made = useQuery({
    queryKey: [...qk.project.apps(projectId), 'made-by', agentName],
    queryFn: () => listApps(projectId, { madeByAgent: agentName }),
    ...contract('inventory'),
  });
  const apps = useMemo(() => (all.data ? gridApps(all.data, canAdmin) : null), [all.data, canAdmin]);
  // A server that cannot say who made an App still lists the ones the Agent owns.
  const mine = useMemo(
    () => (all.data && (made.data || made.isError) ? agentApps(all.data, agentName, new Set((made.data ?? []).map((app) => app.app_id))) : null),
    [all.data, made.data, made.isError, agentName],
  );
  return { apps, mine, failed: all.isError && !all.data, refetch: () => void all.refetch() };
}

/** The Apps section: this Agent's Apps, or the workspace's, each with its live page. */
export function AppsPanel() {
  const t = useTranslations('botPage.panel');
  const tStatus = useTranslations('hardcodedUi.i18nComplete');
  const { projectId, open } = useAgentPanel();
  const view = usePanelView('apps');
  const [shown, setShown] = useState(GALLERY_PAGE);
  const { apps, mine, failed, refetch } = useAgentApps();
  const scoped = view.scope === 'all' ? apps : mine;
  const reveal = useLoadReveal(!scoped);
  const status = (app: App) => appStatus(app, tStatus).label;
  const listed = (scoped ?? []).filter((app) => (view.filter === 'all' || status(app) === view.filter) && app.name.toLowerCase().includes(view.needle));
  const states = [...new Set([...(scoped ?? []).map(status), ...(view.filter === 'all' ? [] : [view.filter])])].sort();
  const href = uiRoutes().apps(projectId);
  return (
    <>
      <PanelToolbar
        section="apps"
        search={t('searchApps')}
        filter={{ label: t('filter.status'), all: t('filter.allStatuses'), options: states.map((state) => ({ id: state, label: state })) }}
      >
        <NewApp />
      </PanelToolbar>
      {failed ? (
        <PanelListFailed title={t('appsFailed')} onRetry={refetch} />
      ) : scoped && listed.length === 0 ? (
        <PanelListEmpty section="apps">{t('noApps')}</PanelListEmpty>
      ) : (
        <PanelGallery label={t('tab.apps')} reveal={reveal} more={listed.length > shown ? () => setShown((count) => count + GALLERY_PAGE) : undefined}>
          {scoped
            ? listed.slice(0, shown).map((app) => (
                <GalleryCard
                  key={app.app_id}
                  href={href ? `${href}?app=${encodeURIComponent(app.app_id)}` : null}
                  title={app.name}
                  glyph={<AppIcon app={app} />}
                  preview={<AppThumb projectId={projectId} app={app} />}
                  meta={
                    <InlineMeta className="flex-nowrap">
                      {view.scope === 'all' && app.display?.agent ? <span className="truncate">{agentDisplayName(app.display.agent)}</span> : null}
                      <span>{status(app)}</span>
                    </InlineMeta>
                  }
                  pin={{ kind: 'app', id: app.app_id, label: app.name }}
                  onOpen={() => open(itemTab({ kind: 'app', id: app.app_id, title: app.name }))}
                />
              ))
            : null}
        </PanelGallery>
      )}
    </>
  );
}

/** An App's live page, for looking at. Its icon when it has none to show. */
function AppThumb({ projectId, app }: { projectId: string; app: App }) {
  const live = !!app.active_deployment_id && appCan(app, 'preview') && app.viewer_can_access !== false;
  const access = useAppAccess(projectId, live ? app.app_id : null, { policy: false, session: live });
  if (!live || access.session.isError)
    return (
      <span className="absolute inset-0 grid place-items-center">
        <AppIcon app={app} className="size-8" />
      </span>
    );
  return <AppPreview app={app} url={access.session.data?.url ?? null} accessError={false} interactive={false} className="absolute inset-0 aspect-auto size-full" />;
}

function NewApp() {
  const t = useTranslations('botPage.add');
  const tApps = useTranslations('appsList');
  const router = useUiRouter();
  const { projectId } = useAgentPanel();
  const canStart = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_SESSION_START).allowed === true;
  if (!canStart || !uiRoutes().apps(projectId)) return null;
  const label = t('new', { kind: tApps('kind.app') });
  return (
    <Hint side="bottom" label={label}>
      <Button variant="ghost" size="icon" aria-label={label} className="text-muted-foreground hover:text-foreground" onClick={() => router.push(`${uiRoutes().project(projectId)}/apps/new`)}>
        <PlusIcon />
      </Button>
    </Hint>
  );
}
