'use client';

/**
 * What a grant to an agent also gives: the agent's connectors and secrets.
 * A connector shows its logo and name, never its slug; hovering it shows the
 * connector's accounts. A secret shows its name.
 */

import { listConnections, listConnectors, listedConnectorAccounts, type AdminConnector } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { KeyIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { useTranslations } from '../../i18n';
import { installedConnectorLogoSource } from '../../internal/connector-logo/connector-logo-source';
import { ConnectorLogo } from '../../internal/connector-logo/connector-logo';
import { useConnectorDisplayName } from '../../customize/connectors/connector-filter';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../../primitives/hover-card';

const CHIP = 'bg-secondary text-foreground inline-flex h-6 max-w-full items-center gap-1.5 rounded-md pr-2 pl-1 text-xs';

export function AgentInheritsPreview({
  projectId,
  declares,
}: {
  projectId?: string;
  declares: { secrets: string[] | 'all'; connectors: string[] | 'all' };
}) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const connectorSlugs = declares.connectors === 'all' ? [] : declares.connectors;
  const secrets = declares.secrets === 'all' ? [] : declares.secrets;
  const connectorsQuery = useQuery({
    queryKey: qk.project.connectors(projectId ?? ''),
    queryFn: () => listConnectors(projectId!, { includeSchemas: false }),
    enabled: !!projectId && connectorSlugs.length > 0,
    ...contract('config'),
  });
  const bySlug = useMemo(
    () => new Map((connectorsQuery.data?.connectors ?? []).map((c) => [c.slug, c] as const)),
    [connectorsQuery.data],
  );
  if (connectorSlugs.length === 0 && secrets.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5" data-testid="agent-inherits">
      <span className="text-muted-foreground text-xs">{t.raw('text4fb37eec9d1d')}</span>
      <ul className="flex flex-wrap gap-1">
        {connectorSlugs.map((slug) => (
          <li key={`c:${slug}`} className="min-w-0">
            <ConnectorChip projectId={projectId} slug={slug} connector={bySlug.get(slug)} />
          </li>
        ))}
        {secrets.map((name) => (
          <li key={`s:${name}`} className="min-w-0">
            <span className={CHIP}>
              <span className="text-muted-foreground flex size-4 items-center justify-center">
                <KeyIcon className="size-3.5" />
              </span>
              <span className="truncate">{name}</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ConnectorChip({ projectId, slug, connector }: { projectId?: string; slug: string; connector?: AdminConnector }) {
  const displayName = useConnectorDisplayName();
  const name = connector ? displayName(connector) : slug;
  const source = connector ? installedConnectorLogoSource(connector) : { slug };
  return (
    <HoverCard openDelay={250}>
      <HoverCardTrigger asChild>
        <span className={CHIP} tabIndex={0}>
          <ConnectorLogo source={source} size="xs" className="size-4 rounded-sm" />
          <span className="truncate">{name}</span>
        </span>
      </HoverCardTrigger>
      <HoverCardContent side="top" align="start" sideOffset={6} animated={false} className="w-64 p-3">
        <ConnectorCard projectId={projectId} slug={slug} name={name} connector={connector} />
      </HoverCardContent>
    </HoverCard>
  );
}

function ConnectorCard({
  projectId,
  slug,
  name,
  connector,
}: {
  projectId?: string;
  slug: string;
  name: string;
  connector?: AdminConnector;
}) {
  const t = useTranslations('agentSettings.inherits');
  // The same key the connector pages read, so an open page and this card share one fetch.
  const connections = useQuery({
    queryKey: ['connections', projectId],
    queryFn: () => listConnections(projectId!),
    staleTime: 30_000,
    enabled: !!projectId && !!connector,
  });
  const accounts = connector ? listedConnectorAccounts(connections.data?.connections, connector) : [];
  const state = connector?.state ?? (connector?.status === 'active' ? 'connected' : connector?.status);
  return (
    <div className="flex flex-col gap-3 text-sm">
      <div className="flex items-center gap-2.5">
        <ConnectorLogo source={connector ? installedConnectorLogoSource(connector) : { slug }} size="sm" />
        <div className="flex min-w-0 flex-col">
          <span className="text-foreground truncate font-medium">{name}</span>
          <span className="text-muted-foreground truncate font-mono text-xs">{slug}</span>
        </div>
      </div>
      {!connector ? (
        <p className="text-muted-foreground text-xs text-pretty">{t('missing')}</p>
      ) : (
        <div className="flex flex-col gap-1.5">
          {state && state !== 'connected' ? (
            <p className="text-muted-foreground text-xs text-pretty">{connector.state_reason ?? t(`state.${state}`)}</p>
          ) : null}
          {connections.isLoading ? null : accounts.length === 0 ? (
            <p className="text-muted-foreground text-xs">{connector.auth_needed === false ? t('noAccountNeeded') : t('noAccounts')}</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {accounts.map((account) => (
                <li key={account.connection_id} className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-foreground truncate">{account.label}</span>
                  <span className="text-muted-foreground shrink-0">
                    {account.owner_type === 'member' ? t('personal') : t('shared')}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
