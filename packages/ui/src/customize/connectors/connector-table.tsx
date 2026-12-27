'use client';

/**
 * The workspace's connectors as one table: what each is, how many accounts
 * it has, how many tools, which agents have access, and whether it works.
 * A row opens the connector: its name is the link. Adding a connector is the page's one button;
 * the app catalogue is not mixed into this list.
 */

import { listConnections, type AdminConnector, type Connection } from '@kortix/sdk';
import { isBuiltInConnector } from '@kortix/shared/built-in-connectors';
import { useQuery } from '@tanstack/react-query';

import { useTranslations } from '../../i18n';
import { ConnectorLogo } from '../../internal/connector-logo/connector-logo';
import { installedConnectorLogoSource } from '../../internal/connector-logo/connector-logo-source';
import { UiLink as Link } from '../../providers/ui-provider';
import { agentConnectorAccess, type AgentGrants } from './agent-access';
import { connectorDisplayName } from './connector-filter';
import { ConnectorStatusBadge } from './connector-identity';
import { connectorHref } from './connector-routes';
import { connectorTone } from './detail/connector-status';
import { useAgentAccess } from './use-agent-access';

// The table owns the tracks and every row is a subgrid, so columns line up
// across rows. Status is `auto`: it fits the widest badge, and a narrow
// window truncates names, never a status.
const TRACKS = 'grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,0.6fr)_minmax(0,1.4fr)_auto] gap-x-4';
const ROW = 'col-span-full grid grid-cols-subgrid items-center px-4';

export interface ConnectorTableRow {
  slug: string;
  /** Working accounts; null for a built-in connector, which runs as its caller. */
  accounts: number | null;
  /** Agents whose kortix.yaml grant holds the connector. */
  agents: string[];
}

/**
 * Accounts and agents with access per connector: the workspace's accounts and
 * each agent's `connectors` grant in kortix.yaml. A built-in connector has no
 * account and every agent holds it.
 */
export function connectorTableRows(
  slugs: readonly string[],
  connections: readonly Pick<Connection, 'connector_alias' | 'status'>[],
  agents: readonly string[],
  grantsOf: (agent: string) => AgentGrants | undefined,
): Map<string, ConnectorTableRow> {
  const rows = new Map<string, ConnectorTableRow>();
  for (const slug of slugs) {
    const builtIn = isBuiltInConnector(slug);
    rows.set(slug, {
      slug,
      accounts: builtIn ? null : connections.filter((c) => c.connector_alias === slug && c.status === 'active').length,
      agents: builtIn ? [...agents] : agents.filter((agent) => agentConnectorAccess(grantsOf(agent), slug).granted),
    });
  }
  return rows;
}

export function ConnectorTable({ projectId, connectors }: { projectId: string; connectors: AdminConnector[] }) {
  const t = useTranslations('connectorTable');
  // Same key and fetcher as the Accounts tab, so both share one cache entry.
  const connectionsQuery = useQuery({
    queryKey: ['connections', projectId],
    queryFn: () => listConnections(projectId),
    staleTime: 30_000,
  });
  const access = useAgentAccess(projectId);
  const connections = connectionsQuery.data?.connections;
  const ready = connections !== undefined && !access.isPending;
  const rows = ready ? connectorTableRows(connectors.map((c) => c.slug), connections, access.agents, access.grantsOf) : null;
  const agentCount = access.agents.length;

  return (
    <div className={`${TRACKS} bg-popover overflow-hidden rounded-lg border`} role="table" aria-label={t('label')} data-testid="connector-table">
      <div role="row" className={`${ROW} text-muted-foreground border-b py-2 text-xs`}>
        <span role="columnheader">{t('connector')}</span>
        <span role="columnheader">{t('accounts')}</span>
        <span role="columnheader">{t('tools')}</span>
        <span role="columnheader">{t('agents')}</span>
        <span role="columnheader">{t('status')}</span>
      </div>
      {connectors.map((connector) => {
        const row = rows?.get(connector.slug);
        const builtIn = isBuiltInConnector(connector.slug);
        const agents = row?.agents ?? [];
        return (
          <div
            key={connector.slug}
            role="row"
            className={`${ROW} hover:bg-hover focus-within:ring-ring relative border-b py-2.5 text-sm last:border-b-0 focus-within:ring-1`}
          >
            <span role="cell" className="flex min-w-0 items-center gap-3">
              <ConnectorLogo source={installedConnectorLogoSource(connector)} size="sm" />
              {/* The name is the link; its hit area stretches over the whole row. */}
              <Link
                href={connectorHref(projectId, connector.slug)}
                className="text-foreground truncate font-medium outline-none after:absolute after:inset-0"
              >
                {connectorDisplayName(connector)}
              </Link>
              {builtIn ? <span className="text-muted-foreground shrink-0 text-xs">{t('builtIn')}</span> : null}
            </span>
            <span role="cell" className="text-muted-foreground truncate">
              {builtIn ? t('runsAsCaller') : row ? (row.accounts ? t('accountCount', { count: row.accounts }) : t('none')) : '…'}
            </span>
            <span role="cell" className="text-muted-foreground tabular-nums">
              {connector.actions.length}
            </span>
            <span role="cell" className="text-muted-foreground truncate">
              {!rows ? '…' : agents.length === 0 ? '—' : agentCount > 0 && agents.length === agentCount ? t('everyAgent') : agents.join(', ')}
            </span>
            <span role="cell" className="flex min-w-0">
              <ConnectorStatusBadge connector={connector} accountCount={row?.accounts ?? undefined} />
              {/* Connected draws no badge: say it in words so the column never reads blank. */}
              <ReadyWord connector={connector} accounts={row?.accounts ?? undefined} />
            </span>
          </div>
        );
      })}
    </div>
  );
}

function ReadyWord({ connector, accounts }: { connector: AdminConnector; accounts?: number }) {
  const t = useTranslations('connectorTable');
  return connectorTone(connector, accounts) === 'connected' ? <span className="text-muted-foreground text-sm">{t('ready')}</span> : null;
}
