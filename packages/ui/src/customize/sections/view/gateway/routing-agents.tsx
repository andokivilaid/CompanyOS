'use client';

/** Every agent's route on one list. A row shows the whole route at rest and edits it in place. */

import { CaretDownIcon } from '@phosphor-icons/react';
import { getProjectDetail, type ProjectConfigSummary } from '@kortix/sdk';
import { contract, qk, useGatewayRoutingPolicy } from '@kortix/sdk/react';
import { agentDisplayName, isMyKortixAgentName, MY_KORTIX_DISPLAY_NAME } from '@kortix/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { useTranslations } from '../../../../i18n';
import { AgentMark } from '../../../../internal/components/agent-mark';
import { agentHref } from '../../../../internal/lib/capability-tab-routes';
import { cn } from '../../../../internal/lib/utils';
import { Button } from '../../../../primitives/button';
import {
  Disclosure,
  DisclosureContent,
  DisclosureTrigger,
} from '../../../../primitives/disclosure';
import { SettingsEmpty, SettingsRowGroup } from '../../../../primitives/settings-row';
import { Skeleton } from '../../../../primitives/skeleton';
import { Tabs, TabsList, TabsTrigger } from '../../../../primitives/tabs';
import { UiLink } from '../../../../providers/ui-provider';
import { AgentRouteStrip, useRouteSourceLine } from '../../../agents/agent-routing-section';
import { agentEditorHref } from '../../../agents/agent-tabs';
import { useAgentRoute } from '../../../agents/use-agent-route';
import { RoutingHead, Then } from './route-strip';
import { ConditionSelect, findModel, ModelMark, modelLabel, type RoutingModel } from './routing-parts';

type ConfigAgent = ProjectConfigSummary['agents'][number];

/** The agents a model runs. A program agent runs its command, so it has no route. */
export function routedAgents(config: Pick<ProjectConfigSummary, 'agents'> | undefined): ConfigAgent[] {
  return (config?.agents ?? []).filter((agent) => !agent.run);
}

/** How many models a row shows before it is opened. A phone shows two, so the name keeps its room. */
const RESTING_MODELS = 4;
const RESTING_MODELS_PHONE = 2;

function AgentLine({
  projectId,
  agent,
  models,
}: {
  projectId: string;
  agent: ConfigAgent;
  models: RoutingModel[];
}) {
  const t = useTranslations('gatewayRouting');
  const sourceLine = useRouteSourceLine();
  const [open, setOpen] = useState(false);
  const builtIn = agent.platform === true;
  const label = isMyKortixAgentName(agent.name)
    ? MY_KORTIX_DISPLAY_NAME
    : agentDisplayName(agent.name, agent.title);
  const route = useAgentRoute({
    projectId,
    agentName: agent.name,
    label,
    pinnedModel: agent.model ?? undefined,
  });
  const { own, chain, primary, availability } = route;
  // The platform owns a built-in agent, so its route cannot be set.
  const editable = route.canWrite && !builtIn;
  const wires = chain?.models.filter((wire) => wire !== primary) ?? [];
  const resting = primary ? [primary, ...wires] : wires;

  return (
    <Disclosure open={open} onOpenChange={setOpen}>
      <DisclosureTrigger>
        <button
          type="button"
          className="hover:bg-foreground/3 focus-visible:ring-ring/40 flex w-full cursor-pointer items-center gap-3 px-4 py-2.5 text-left outline-none transition-colors duration-fast focus-visible:ring-2 focus-visible:ring-inset"
        >
          <AgentMark slug={agent.name} size={21} hint={false} />
          <span className="min-w-0 flex-1 sm:w-44 sm:flex-none">
            <span className="block truncate text-sm" title={label}>
              {label}
            </span>
            <span
              className="text-muted-foreground block truncate text-xs"
              title={chain ? sourceLine(route, models) : undefined}
            >
              {chain ? sourceLine(route, models) : '\u00a0'}
            </span>
          </span>
          {/* Ink when the route is the agent's own, muted when it is inherited. */}
          <span
            className={cn(
              'flex min-w-0 items-center gap-2 text-sm transition-colors duration-normal sm:flex-1',
              own ? 'text-foreground' : 'text-muted-foreground',
            )}
          >
            {!chain ? (
              route.failed ? null : <Skeleton className="h-4 w-32 motion-reduce:animate-none" />
            ) : (
              <>
                {resting.slice(0, RESTING_MODELS).map((wire, index) => (
                  <span
                    key={wire}
                    className={cn(
                      'min-w-0 items-center gap-2',
                      index < RESTING_MODELS_PHONE ? 'flex' : 'hidden sm:flex',
                      availability[wire] === false && 'opacity-50',
                    )}
                  >
                    {index ? <Then className="size-3" /> : null}
                    <ModelMark model={findModel(models, wire)} />
                    <span className="sr-only lg:hidden">{modelLabel(models, wire)}</span>
                    <span
                      className="hidden max-w-44 min-w-0 truncate lg:block"
                      title={modelLabel(models, wire)}
                    >
                      {modelLabel(models, wire)}
                    </span>
                  </span>
                ))}
                {resting.length > RESTING_MODELS_PHONE ? (
                  <span className="text-muted-foreground shrink-0 text-xs tabular-nums sm:hidden">
                    +{resting.length - RESTING_MODELS_PHONE}
                  </span>
                ) : null}
                {resting.length > RESTING_MODELS ? (
                  <span className="text-muted-foreground hidden shrink-0 text-xs tabular-nums sm:block">
                    +{resting.length - RESTING_MODELS}
                  </span>
                ) : null}
                {wires.length ? null : (
                  <span className="text-muted-foreground hidden shrink-0 text-xs sm:block">
                    {t('noBackups')}
                  </span>
                )}
              </>
            )}
          </span>
          <CaretDownIcon
            className={cn(
              'text-muted-foreground size-3.5 shrink-0 transition-transform duration-normal ease-out motion-reduce:transition-none',
              open && 'rotate-180',
            )}
          />
        </button>
      </DisclosureTrigger>
      <DisclosureContent>
        <div className="space-y-3 px-4 pt-1 pb-4 sm:pl-12">
          <AgentRouteStrip route={route} models={models} editable={editable} />
          <div className="flex flex-wrap items-center gap-2">
            {own?.models.length ? (
              <ConditionSelect
                value={own.fallbackOn}
                disabled={!editable}
                onChange={(fallbackOn) => route.save({ ...own, fallbackOn })}
              />
            ) : null}
            {!editable || route.failed ? null : own ? (
              <Button
                type="button"
                variant="ghost"
                className="text-muted-foreground"
                disabled={route.resetting}
                onClick={route.reset}
              >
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
            )}
            {builtIn ? null : (
              <Button asChild variant="ghost" className="text-muted-foreground">
                <UiLink href={agentEditorHref(agentHref(projectId, agent.name), 'model')}>
                  {t('openAgent')}
                </UiLink>
              </Button>
            )}
          </div>
        </div>
      </DisclosureContent>
    </Disclosure>
  );
}

export function RoutingAgents({
  projectId,
  models,
}: {
  projectId: string;
  models: RoutingModel[];
}) {
  const t = useTranslations('gatewayRouting');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const routing = useGatewayRoutingPolicy(projectId);
  const detail = useQuery({
    queryKey: qk.project.detail(projectId),
    queryFn: () => getProjectDetail(projectId),
    ...contract('config'),
  });
  // The agents that had their own backups when the tab was picked: a row stays put while it is edited.
  const [ownAtPick, setOwnAtPick] = useState<Set<string> | null>(null);
  const all = routedAgents(detail.data?.config);
  const agents = ownAtPick ? all.filter((agent) => ownAtPick.has(agent.name)) : all;
  if (detail.data && all.length === 0) return null;

  return (
    <section className="space-y-3">
      <RoutingHead
        title={t('agents')}
        action={
          <Tabs
            value={ownAtPick ? 'own' : 'all'}
            onValueChange={(next) =>
              setOwnAtPick(
                next === 'own' ? new Set(Object.keys(routing.data?.agents ?? {})) : null,
              )
            }
          >
            <TabsList type="secondary" size="sm">
              <TabsTrigger value="all">{t('filterAll')}</TabsTrigger>
              <TabsTrigger value="own">{t('sourceOwn')}</TabsTrigger>
            </TabsList>
          </Tabs>
        }
      />
      {detail.isError && !detail.data ? (
        <SettingsEmpty
          action={
            <Button type="button" variant="outline" onClick={() => void detail.refetch()}>
              {tI18nComplete.raw('text942087cc2d41')}
            </Button>
          }
        >
          {t('agentsFailed')}
        </SettingsEmpty>
      ) : !detail.data ? (
        <Skeleton className="h-40 rounded-xl motion-reduce:animate-none sm:-mx-4" />
      ) : agents.length ? (
        <SettingsRowGroup>
          {agents.map((agent) => (
            <div key={agent.name}>
              <AgentLine projectId={projectId} agent={agent} models={models} />
            </div>
          ))}
        </SettingsRowGroup>
      ) : (
        <SettingsEmpty>{t('agentsEmpty')}</SettingsEmpty>
      )}
    </section>
  );
}
