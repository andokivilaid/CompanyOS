'use client';

/** The agent page's "If the model fails": the same route line the Routing tab draws, for one agent. */

import type { RuntimeAgentConfig } from '@kortix/sdk';
import { useProjectModels } from '@kortix/sdk/react';
import { agentDisplayName } from '@kortix/shared';

import { useTranslations } from '../../i18n';
import { cn } from '../../internal/lib/utils';
import { Button } from '../../primitives/button';
import { Skeleton } from '../../primitives/skeleton';
import { EditorSection, useEditorSectionStyle } from '../sections/view/agent-editor-primitives';
import { RouteStrip } from '../sections/view/gateway/route-strip';
import { ConditionSelect, modelLabel, type RoutingModel } from '../sections/view/gateway/routing-parts';
import { type AgentRoute, useAgentRoute } from './use-agent-route';

/** Where the agent's route comes from, in words. */
export function useRouteSourceLine() {
  const t = useTranslations('gatewayRouting');
  return ({ own, source, primary }: AgentRoute, models: RoutingModel[]) => {
    if (own) return own.models.length ? t('sourceOwn') : t('sourceNone');
    return source === 'exception'
      ? t('sourceException', { model: modelLabel(models, primary) })
      : t('sourceWorkspace');
  };
}

/** The route, or what stands in for it while it loads and when it cannot be read. */
export function AgentRouteStrip({
  route,
  models,
  editable,
}: {
  route: AgentRoute;
  models: RoutingModel[];
  editable: boolean;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  if (route.failed) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-destructive text-sm">{tI18nComplete.raw('textb728bd912cde')}</p>
        <Button type="button" variant="outline" onClick={route.retry}>
          {tI18nComplete.raw('text942087cc2d41')}
        </Button>
      </div>
    );
  }
  if (!route.chain) return <Skeleton className="h-8 w-40 motion-reduce:animate-none" />;
  return (
    <RouteStrip
      primary={route.primary}
      chain={route.chain}
      models={models}
      availability={route.availability}
      onChange={editable && route.own ? route.save : undefined}
    />
  );
}

export function AgentRoutingSection({
  projectId,
  agentName,
  pinnedModel,
}: {
  projectId: string;
  agentName: string;
  /** The model pinned in the agent's config, when there is one. */
  pinnedModel?: RuntimeAgentConfig['model'];
}) {
  const t = useTranslations('gatewayRouting');
  const models = useProjectModels(projectId);
  const sourceLine = useRouteSourceLine();
  const flat = useEditorSectionStyle() === 'flat';
  const route = useAgentRoute({
    projectId,
    agentName,
    pinnedModel,
    label: agentDisplayName(agentName),
  });
  if (!route.ready) return null;
  const { own, chain, canWrite, failed } = route;

  return (
    <EditorSection
      title={t('agentTitle')}
      trailing={
        !canWrite || failed ? undefined : own ? (
          <Button type="button" variant="secondary" disabled={route.resetting} onClick={route.reset}>
            {t('agentReset')}
          </Button>
        ) : (
          <Button
            type="button"
            variant="secondary"
            disabled={!route.canCopy}
            onClick={route.copyInherited}
          >
            {t('useOwn')}
          </Button>
        )
      }
    >
      <div
        className={cn(
          'flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between',
          flat ? 'py-3.5' : 'px-4 py-3',
        )}
      >
        <AgentRouteStrip route={route} models={models} editable={canWrite} />
        {own?.models.length ? (
          <ConditionSelect
            value={own.fallbackOn}
            disabled={!canWrite}
            onChange={(fallbackOn) => route.save({ ...own, fallbackOn })}
          />
        ) : own || !chain ? null : (
          <span className="text-muted-foreground shrink-0 text-xs sm:leading-8">
            {sourceLine(route, models)}
          </span>
        )}
      </div>
    </EditorSection>
  );
}
