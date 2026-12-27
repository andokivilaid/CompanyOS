'use client';

/**
 * Who may use which account, and what runs without asking: one row per agent
 * × account. An agent's Connectors view lists its rows; a connector's Access
 * tab lists the connector's, grouped by account. Both read the same cells and save through the
 * same actions, at once, with `setAgentConnectorAccess`. A level is a rule set
 * on the connector (`access-level.ts`).
 */

import {
  listConnections,
  listConnectors,
  upsertConnectorPolicySet,
  type AccessConnector,
  type AgentConnectorAccessCell,
  type Connection,
} from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';

import { ruleSetsForAgent } from '../connectors/tools/policy-sets';
import { levelOfSet, presetSetName, type AccessLevel } from './access-level';
import { useAgentConnectorAccess, useConnectorAccess, useSaveConnectorAccess } from './use-connector-access';

export type AccountReach = 'shared' | 'private';

type HeldAccount = { connection_id: string | null; policy_set: string | null; default: boolean };

/** One agent × account. `connectionId` null: a built-in connector (runs as the agent). */
export interface ConnectionRow {
  key: string;
  agent: string;
  slug: string;
  connectorName: string;
  builtIn: boolean;
  connectionId: string | null;
  label: string;
  /** Who the account signs in as (an email, a handle), when known. */
  identity: string | null;
  reach: AccountReach;
  /** The account as the workspace lists it, for who may use it; null when the viewer cannot see it. */
  connection: Connection | null;
  /** Given to the agent: its rule set and level. */
  policySet: string | null;
  level: AccessLevel | null;
  isDefault: boolean;
  /** Other accounts of the same connector the agent has. */
  siblings: number;
  /** Every account the agent holds on this connector, as saved: what a change rewrites. */
  held: HeldAccount[];
  /** The agent's default account here is one the viewer is not shown (another member's private account): only its owner moves it. */
  hasHiddenDefault: boolean;
  /** The connector's rule sets this agent may run under: the shared ones and its own `@<agent>`. */
  ruleSets: readonly string[];
}

/** A preset, the workspace's rules (`base`), or a set that exists (the agent's own, saved by Customize). */
export type LevelPick = Exclude<AccessLevel, 'custom'> | 'base' | { set: string };

/** One agent × connector: a save rewrites all its accounts, so one save runs at a time. */
const savingKey = (row: Pick<ConnectionRow, 'agent' | 'slug'>) => `${row.agent}:${row.slug}`;

/** What a row shows while its connector saves. */
export interface RowSaving {
  /** This row is the one that changes, not another account of the same connector. */
  here: boolean;
  /** The level just picked here; null: another row's, or a change that picks none (remove, default). */
  level: LevelPick | null;
}

type Cell = AgentConnectorAccessCell;
type AccountOf = { connection_id: string | null; label: string; owner_type: string };

function reachOf(connection: Connection | undefined, ownerType: string): AccountReach {
  if (!connection) return ownerType === 'member' ? 'private' : 'shared';
  if (connection.owner_type === 'project') return 'shared';
  return connection.shared_with?.some((share) => share.principal_type === 'project') ? 'shared' : 'private';
}

function useConnectionsById(projectId: string) {
  const connections = useQuery({ queryKey: ['connections', projectId], queryFn: () => listConnections(projectId), staleTime: 30_000 });
  return useMemo(() => new Map((connections.data?.connections ?? []).map((c) => [c.connection_id, c])), [connections.data]);
}

/** The rows of one agent on one connector: the accounts it holds, and the ones it may still be given. */
function rowsOf(agent: string, connector: AccessConnector, cell: Cell, byId: Map<string, Connection>) {
  const held: HeldAccount[] = cell.granted ? cell.accounts.map((a) => ({ connection_id: a.connection_id, policy_set: a.policy_set, default: a.default })) : [];
  const row = (account: AccountOf, extra: Partial<ConnectionRow>): ConnectionRow => {
    const connection = account.connection_id ? byId.get(account.connection_id) : undefined;
    return {
      key: `${agent}:${connector.slug}:${account.connection_id ?? 'self'}`,
      agent,
      slug: connector.slug,
      connectorName: connector.name,
      builtIn: connector.built_in,
      connectionId: account.connection_id,
      label: account.label,
      identity: connection?.connected_as ?? null,
      reach: reachOf(connection, account.owner_type),
      connection: connection ?? null,
      policySet: null,
      level: null,
      isDefault: false,
      siblings: 0,
      held,
      hasHiddenDefault: cell.has_hidden_default === true,
      // Another agent's own set (`@<agent>`) is never this agent's to run under.
      ruleSets: ruleSetsForAgent(connector.policy_sets, agent),
      ...extra,
    };
  };
  if (connector.built_in) {
    return {
      given: [row({ connection_id: null, label: connector.name, owner_type: 'project' }, { policySet: cell.policy_set, level: levelOfSet(cell.policy_set, agent, null) })],
      available: [] as ConnectionRow[],
    };
  }
  const accounts = cell.granted ? cell.accounts : [];
  return {
    given: accounts.map((account) =>
      row(account, {
        policySet: account.policy_set,
        level: levelOfSet(account.policy_set, agent, account.label),
        isDefault: account.default,
        siblings: accounts.length - 1,
      }),
    ),
    available: connector.available_accounts
      .filter((account) => !accounts.some((a) => a.connection_id === account.connection_id))
      .map((account) => row(account, {})),
  };
}

/**
 * The accounts a give saves: the agent's accounts as held, then `row`'s. The
 * new one is the default only when the connector has no default at all: the
 * agent holds nothing shown, and its default is no hidden account (AD53: only
 * that account's owner moves it, a mark answers 409).
 */
export function accountsAfterGive(row: ConnectionRow, policySet: string | null): HeldAccount[] {
  return [...row.held, { connection_id: row.connectionId, policy_set: policySet, default: row.held.length === 0 && !row.hasHiddenDefault }];
}

/** The accounts a remove saves. Removing the default marks the first remaining one; removing another account marks nothing. */
export function accountsAfterRemove(row: ConnectionRow): HeldAccount[] {
  const rest = row.held.filter((a) => a.connection_id !== row.connectionId);
  if (row.isDefault && rest.length > 0 && !rest.some((a) => a.default)) rest[0] = { ...rest[0]!, default: true };
  return rest;
}

/** Give, change, remove and make default: each saves at once. */
function useAccessActions(projectId: string, allSlugs: readonly string[], onSaved?: () => void) {
  const queryClient = useQueryClient();
  const save = useSaveConnectorAccess(projectId);
  const [saving, setSaving] = useState<ReadonlyMap<string, { rowKey: string; pick: LevelPick | null }>>(new Map());
  const savingOf = useCallback(
    (row: ConnectionRow): RowSaving | null => {
      const current = saving.get(savingKey(row));
      if (!current) return null;
      const here = current.rowKey === row.key;
      return { here, level: here ? current.pick : null };
    },
    [saving],
  );

  /** The rule set for a level: a preset is created, or refreshed from the current tools, first. Null: the workspace's rules. */
  const setFor = async (row: ConnectionRow, pick: LevelPick): Promise<string | null> => {
    if (pick === 'base') return null;
    if (typeof pick !== 'string') return pick.set;
    const name = presetSetName(pick);
    await upsertConnectorPolicySet(projectId, row.slug, name, { template: pick === 'read' ? 'read_access' : 'full_access' });
    return name;
  };
  // No account left: the connector leaves the agent's kortix.yaml grant too. A hidden default stays given (AD53): the grant stays.
  const write = (row: ConnectionRow, accounts: HeldAccount[]) => {
    const leaves = accounts.length === 0 && !row.hasHiddenDefault;
    // Without the slugs, a grant of every connector would be rewritten as none.
    if (leaves && allSlugs.length === 0) throw new Error('The connector list has not loaded yet. Try again.');
    return save.mutateAsync({ agent: row.agent, slug: row.slug, accounts, ...(leaves ? { remove: { allSlugs } } : {}) });
  };
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: qk.project.connectors(projectId) });
    void queryClient.invalidateQueries({ queryKey: ['connector-policies', projectId] });
    onSaved?.();
  };

  // The pick stays on screen until the saved rows are read back, so the old level never flashes.
  const begin = (row: ConnectionRow, pick: LevelPick | null) => setSaving((map) => new Map(map).set(savingKey(row), { rowKey: row.key, pick }));
  const end = async (row: ConnectionRow) => {
    refresh();
    // The save already started this read (`useSaveConnectorAccess`): join it, never start it over.
    await queryClient.invalidateQueries({ queryKey: ['connector-access', projectId] }, { cancelRefetch: false }).catch(() => undefined);
    setSaving((map) => {
      const next = new Map(map);
      next.delete(savingKey(row));
      return next;
    });
  };
  const track = {
    onMutate: ({ row, pick }: { row: ConnectionRow; pick: LevelPick }) => begin(row, pick),
    onSettled: (_data: unknown, _error: unknown, { row }: { row: ConnectionRow }) => end(row),
  };
  const trackRow = {
    onMutate: (row: ConnectionRow) => begin(row, null),
    onSettled: (_data: unknown, _error: unknown, row: ConnectionRow) => end(row),
  };

  return {
    savingOf,
    give: useMutation({
      mutationFn: async ({ row, pick }: { row: ConnectionRow; pick: LevelPick }) => {
        await write(row, accountsAfterGive(row, await setFor(row, pick)));
      },
      ...track,
    }),
    setLevel: useMutation({
      mutationFn: async ({ row, pick }: { row: ConnectionRow; pick: LevelPick }) => {
        const set = await setFor(row, pick);
        const held = row.builtIn
          ? [{ connection_id: null, policy_set: set, default: true }]
          : row.held.map((a) => (a.connection_id === row.connectionId ? { ...a, policy_set: set } : a));
        await write(row, held);
      },
      ...track,
    }),
    remove: useMutation({
      mutationFn: (row: ConnectionRow) => write(row, accountsAfterRemove(row)),
      ...trackRow,
    }),
    makeDefault: useMutation({
      mutationFn: (row: ConnectionRow) => write(row, row.held.map((a) => ({ ...a, default: a.connection_id === row.connectionId }))),
      ...trackRow,
    }),
  };
}

export type AccessActions = ReturnType<typeof useAccessActions>;

/** One agent's rows across every connector. */
export function useAgentConnections(projectId: string, agent: string, onSaved?: () => void) {
  const access = useAgentConnectorAccess(projectId, agent);
  const byId = useConnectionsById(projectId);
  const cells = useMemo(() => access.data?.connectors ?? [], [access.data]);
  const { given, available } = useMemo(() => {
    const out = { given: [] as ConnectionRow[], available: [] as ConnectionRow[] };
    for (const cell of cells) {
      const rows = rowsOf(agent, cell, cell, byId);
      out.given.push(...rows.given);
      out.available.push(...rows.available);
    }
    return out;
  }, [cells, byId, agent]);
  const actions = useAccessActions(projectId, cells.map((c) => c.slug), onSaved);
  return { isLoading: access.isLoading, error: access.error, given, available, ...actions };
}

/** One account of a connector, as its Access tab groups it. */
export interface ConnectorAccount {
  connectionId: string;
  label: string;
  isDefault: boolean;
  /** The account as the workspace lists it, for who may use it; null when the viewer cannot see it. */
  connection: Connection | null;
}

/**
 * One connector's rows across every agent; `agents` lists the agents with none
 * yet; `accounts` lists every account once, the ones an agent holds but the
 * connector no longer offers last, so no given row is left without a group.
 */
export function useConnectorAgents(projectId: string, slug: string) {
  const access = useConnectorAccess(projectId, slug);
  const byId = useConnectionsById(projectId);
  const data = access.data;
  const { given, available, agents, accounts } = useMemo(() => {
    const out = { given: [] as ConnectionRow[], available: [] as ConnectionRow[], agents: [] as string[], accounts: [] as ConnectorAccount[] };
    if (!data) return out;
    for (const cell of data.agents) {
      const rows = rowsOf(cell.agent, data, cell, byId);
      out.given.push(...rows.given);
      out.available.push(...rows.available);
      if (rows.given.length === 0) out.agents.push(cell.agent);
    }
    if (data.built_in) return out;
    const seen = new Set<string>();
    const add = (connectionId: string, label: string, isDefault: boolean) => {
      if (seen.has(connectionId)) return;
      seen.add(connectionId);
      const connection = byId.get(connectionId) ?? null;
      out.accounts.push({ connectionId, label: connection?.label ?? label, isDefault: connection?.is_default ?? isDefault, connection });
    };
    for (const account of data.available_accounts) add(account.connection_id, account.label, account.is_default);
    for (const row of out.given) if (row.connectionId) add(row.connectionId, row.label, false);
    return out;
  }, [data, byId]);
  // Removing the last account takes the connector out of the agent's grant. A
  // grant of every connector is then rewritten as the list of the others, so
  // the actions need every slug, never only this one.
  const connectors = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
  });
  const allSlugs = useMemo(() => (connectors.data?.connectors ?? []).map((c) => c.slug), [connectors.data]);
  const actions = useAccessActions(projectId, allSlugs);
  return { isLoading: access.isLoading || !connectors.isSuccess, error: access.error, connector: data ?? null, given, available, agents, accounts, ...actions };
}
