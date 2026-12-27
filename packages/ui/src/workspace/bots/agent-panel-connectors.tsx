'use client';

import { listConnectors } from '@kortix/sdk';
import { contract, FRESHNESS, qk } from '@kortix/sdk/react';
import { SlidersHorizontalIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { filterConnectors, useConnectorDisplayName } from '../../customize/connectors/connector-filter';
import { ConnectorStatusBadge } from '../../customize/connectors/connector-identity';
import { providerLabel } from '../../customize/connectors/provider-label';
import { useLoadReveal } from '../../customize/shared/capability-skeleton';
import { useTranslations } from '../../i18n';
import { ConnectorLogo } from '../../internal/connector-logo/connector-logo';
import { installedConnectorLogoSource } from '../../internal/connector-logo/connector-logo-source';
import { useAgentConfig } from '../../internal/hooks/projects/use-agent-config';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { holdsConnector } from './agent-connector-grant';
import { useAgentPanel, usePanelView } from './agent-panel-context';
import { PANEL_LIST, PanelRow, PanelRowsSkeleton } from './agent-panel-rows';
import { PanelListEmpty, PanelListFailed, PanelToolbar } from './agent-panel-toolbar';

/** The Connectors tab: what this Agent can use, or every connector of the workspace. They are changed in the Agent's settings. */
export function ConnectorsPanel() {
  const t = useTranslations('botPage.panel');
  const tPages = useTranslations('connectorPages');
  const { projectId, agentName, bot, openSettings } = useAgentPanel();
  const { scope, query } = usePanelView('connectors');
  const displayName = useConnectorDisplayName();
  // My Kortix is no agent of kortix.yaml: it has no grant to narrow to.
  const own = scope === 'agent' && !bot.builtin;
  const list = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract(FRESHNESS.connectors),
  });
  const config = useAgentConfig(projectId, own ? agentName : undefined);
  const loaded = !!list.data && (!own || !!config.data);
  const failed = !loaded && (list.isError || (own && config.isError));
  const reveal = useLoadReveal(!loaded && !failed);
  const grant = config.data?.block?.connectors;
  const connectors = useMemo(
    () =>
      filterConnectors(
        (list.data?.connectors ?? []).filter((connector) => !own || holdsConnector(grant, connector.slug)),
        { query, describe: (connector) => providerLabel(connector.provider) },
      ),
    [list.data, own, grant, query],
  );
  const edit = openSettings ? () => openSettings('connections') : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PanelToolbar section="connectors" search={tPages('searchInstalled')} scope={!bot.builtin}>
        {edit ? (
          <Hint side="bottom" label={t('editConnectors')}>
            <Button variant="ghost" size="icon" aria-label={t('editConnectors')} aria-haspopup="dialog" className="text-muted-foreground hover:text-foreground" onClick={edit}>
              <SlidersHorizontalIcon />
            </Button>
          </Hint>
        ) : null}
      </PanelToolbar>
      {failed ? (
        <PanelListFailed title={t('connectorsFailed')} onRetry={() => void (own && !config.data ? config : list).refetch()} />
      ) : !loaded ? (
        <PanelRowsSkeleton label={t('tab.connectors')} leading />
      ) : connectors.length === 0 ? (
        <PanelListEmpty section="connectors">{t('noConnectors')}</PanelListEmpty>
      ) : (
        <ul aria-label={t('tab.connectors')} className={cn(PANEL_LIST, reveal)}>
          {connectors.map((connector) => (
            <PanelRow
              key={connector.slug}
              leading={<ConnectorLogo source={installedConnectorLogoSource(connector)} size="sm" />}
              title={displayName(connector)}
              meta={providerLabel(connector.provider)}
              trailing={<ConnectorStatusBadge connector={connector} />}
              onOpen={edit}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
