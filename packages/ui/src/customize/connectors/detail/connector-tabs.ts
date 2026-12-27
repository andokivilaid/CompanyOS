import type { AdminConnector } from '@kortix/sdk';
import { isBuiltInConnector } from '@kortix/shared/built-in-connectors';

export type ConnectorTab = 'accounts' | 'tools' | 'events' | 'agents' | 'triggers' | 'settings';

/**
 * Tab order never changes. A tab that does not apply is absent; the ones that
 * remain keep their positions, so the surface does not reshape per connector.
 */
export const CONNECTOR_TABS: readonly ConnectorTab[] = ['accounts', 'tools', 'events', 'agents', 'triggers', 'settings'];

/** `hardcodedUi.i18nComplete` key of each tab's label. */
export const CONNECTOR_TAB_LABEL_KEY: Record<ConnectorTab, string> = {
  accounts: 'text8a7c8b67fe8b',
  tools: 'text9d2b6f0c41ae',
  events: 'connectorEventsTab',
  // Labelled "Access": who may use each account, people and agents.
  agents: 'textec5ba0abb717',
  triggers: 'texte62f2148a64d',
  settings: 'text74a883a037bc',
};

/**
 * Which tabs a connector shows.
 *
 * - The name, icon, status and connect action live in the modal header, above
 *   every tab — so there is no separate Overview tab.
 * - Every connector has Accounts. For the computer connector, each account is
 *   one paired machine.
 * - Tools and Settings mutate project state, so they are writer-only. Accounts
 *   stays for readers: it is how they see whether the connector works, and how
 *   they connect their own account.
 * - Access (key `agents`) lists, per account, who may use it: the people row
 *   and one row per agent with its rule set. Accounts holds the credentials
 *   only. It shows for readers too (read-only), except on a channel or the
 *   computer: those reach every agent and have no kortix.yaml entry to grant,
 *   so their Accounts list keeps who may use each account.
 * - Events lists the event types the connector declares (an App connector, a
 *   channel), each with "Create trigger". It shows for readers too: it is a list.
 * - Kortix and Kortix Toolbox (`isBuiltInConnector`) act as their caller: no
 *   Accounts and no Settings. They open on Rules.
 * - Triggers lists the app event triggers on this connector. It shows only when
 *   the connector's app has events (`hasEvents`), and for readers too: it is a
 *   list, and its New button is gated on its own permission.
 * - The computer connector is built in: nothing to configure and it cannot be
 *   removed, so it has no Settings.
 * - Kortix and Kortix Toolbox (`isBuiltInConnector`) act as their caller: no
 *   Accounts and no Settings. They open on Rules.
 */
export function connectorTabs(
  connector: AdminConnector,
  caps: { canWrite: boolean; hasEvents?: boolean; declaresEvents?: boolean },
): ConnectorTab[] {
  const present = new Set<ConnectorTab>();
  // A built-in connector acts as its caller: no account to add, nothing to set.
  const builtIn = isBuiltInConnector(connector.slug);
  if (!builtIn) present.add('accounts');
  if (caps.canWrite) present.add('tools');
  if (caps.declaresEvents) present.add('events');
  if (connectorHasAccessTab(connector)) present.add('agents');
  if (caps.hasEvents) present.add('triggers');
  if (caps.canWrite && connector.provider !== 'computer' && !builtIn) present.add('settings');
  return CONNECTOR_TABS.filter((tab) => present.has(tab));
}

/** Whether the connector has an Access tab. Without one, its Accounts list says who may use each account. */
export function connectorHasAccessTab(connector: Pick<AdminConnector, 'provider'>): boolean {
  return connector.provider !== 'channel' && connector.provider !== 'computer';
}
