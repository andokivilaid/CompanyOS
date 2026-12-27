/** Connector row reads shared by the DB-backed deps: auth/headers/base URL of a row, its connected state, the active connection, and the policy loaders. */
import type { AgentConnectorAccessEntry } from '@kortix/db';
import { kortixAgentServiceForUrl } from './kortix-agent/host';
import { hasPhoneNumbers, loadPhoneNumberAccountForNumber } from '../channels/phone/numbers';
import {
  connectorActions,
  connectorConnections,
  connectorPolicies,
  connectorPolicySets,
  connectors,
  connectorProjectPolicies,
  connectorProjectSettings,
  projectSessions,
} from '@kortix/db';
import { sanitizeConnectorHeaders } from '@kortix/manifest-schema';
import { and, eq, inArray } from 'drizzle-orm';
import {
  hasEmailInboxes,
  loadEmailInboxAccountForInbox,
  loadSlackInstall,
  loadTeamsInstall,
  loadTelegramInstall,
  loadDiscordInstall,
} from '../channels/install-store';
import { callPolicySetOf, deciderGrantOf, principalMayUseConnector } from './principal-access';
import { accessEntriesFor, pickAccessAccount } from '../iam/agent-connector-access';
import {
  canonicalConnectorAlias,
  resolveSessionConnectorConnection,
  type ResolvedSessionConnectorConnection,
} from '../projects/lib/session-connector-bindings';
import { db } from '../shared/db';
import {
  connectionIsEffectiveProjectDefault,
  credentialExists,
  connectionCredentialExists,
} from './credentials';
import type { ConnectorAuth } from './call';
import { loadProjectPoliciesFor, policiesOfStoredSet, toPolicy } from './project-policies';

export { policiesOfStoredSet };

export { loadProjectPoliciesFor };
import { type DefaultMode, type Policy, type PolicyAction, type Risk, parseStoredConditions, resolveEffectiveAction } from './policy';
import type { ConnectorPrincipal } from './router-contract';

const DEFAULT_AUTH: ConnectorAuth = {
  type: 'none',
  in: 'header',
  name: null,
  prefix: null,
};

export type ConnectorRow = typeof connectors.$inferSelect;

export function authOf(row: ConnectorRow): { auth: ConnectorAuth; hasAuth: boolean } {
  const cfg = (row.config ?? {}) as Record<string, any>;
  const auth: ConnectorAuth = cfg.auth
    ? {
        type: cfg.auth.type,
        in: cfg.auth.in ?? 'header',
        name: cfg.auth.name ?? null,
        prefix: cfg.auth.prefix ?? null,
      }
    : DEFAULT_AUTH;
  const hasAuth = row.providerType === 'composio' || auth.type !== 'none';
  return { auth, hasAuth };
}

function metadataString(metadata: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = metadata?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function composioConnectionIsNoAuth(metadata: Record<string, unknown> | null | undefined): boolean {
  return metadata?.provider === 'composio' && metadata.is_no_auth === true;
}

export function composioConnectedAccountId(metadata: Record<string, unknown> | null | undefined): string | null {
  return metadata?.provider === 'composio' ? metadataString(metadata, 'connected_account_id') : null;
}

/**
 * The connector's static request headers (kortix.yaml `headers:`, persisted
 * into `config` by the materializer). Sanitized on the way out — a row written
 * before the header rules existed can never inject an illegal header.
 */
export function headersOf(row: ConnectorRow): Record<string, string> {
  const cfg = (row.config ?? {}) as Record<string, any>;
  return sanitizeConnectorHeaders(cfg.headers);
}

export function baseUrlOf(row: ConnectorRow): string | null {
  const cfg = (row.config ?? {}) as Record<string, any>;
  switch (row.providerType) {
    case 'openapi':
      return cfg.server ?? null;
    case 'http':
      return cfg.baseUrl ?? null;
    case 'graphql':
      return cfg.endpoint ?? null;
    case 'mcp':
      return cfg.url ?? null;
    case 'channel':
      return cfg.baseUrl ?? null;
    // computer: no base URL — the gateway relays via the tunnel core, not HTTP.
    case 'computer':
      return null;
    default:
      return null;
  }
}

/* ─── channel connectors: credential = the platform install token ──────────────
 * A channel connector has no connection_credentials row — its credential is the
 * existing platform install (resolved server-side, always fresh). These three
 * helpers are the single home for that dispatch; everything else stays generic.
 */
export function channelPlatform(config: ConnectorRow['config'] | null): string | null {
  return (config as Record<string, any> | null)?.platform ?? null;
}

/** Cheap "is it connected?" — the install exists (no decrypt). */
async function channelInstalled(
  projectId: string,
  platform: string | null,
  slug?: string | null,
): Promise<boolean> {
  if (platform === 'slack') return (await loadSlackInstall(projectId).catch(() => null)) != null;
  if (platform === 'teams') return (await loadTeamsInstall(projectId).catch(() => null)) != null;
  if (platform === 'telegram') return (await loadTelegramInstall(projectId).catch(() => null)) != null;
  if (platform === 'discord') return (await loadDiscordInstall(projectId).catch(() => null)) != null;
  if (platform === 'email') return hasEmailInboxes(projectId).catch(() => false);
  if (platform === 'phone') return hasPhoneNumbers(projectId).catch(() => false);
  return false;
}

/**
 * Whether a connector's credential is present for `userId` — channel connectors
 * check their platform install; everyone else checks connection_credentials. One
 * place so the catalog + admin listings don't each re-branch on provider.
 */
export async function connectorConnected(
  row: ConnectorRow,
  userId: string | null,
  connection?: {
    connectionId: string;
    isDefault: boolean;
    metadata: Record<string, unknown>;
  } | null,
): Promise<boolean> {
  if (row.providerType === 'channel') {
    const connectionSlug =
      typeof connection?.metadata.connector_slug === 'string'
        ? connection.metadata.connector_slug
        : row.slug;
    if (!(await channelInstalled(row.projectId, channelPlatform(row.config), connectionSlug))) {
      return false;
    }
    if (
      channelPlatform(row.config) === 'email' &&
      typeof connection?.metadata.inbox_id === 'string'
    ) {
      // An email account is connected while its inbox account is active.
      const account = await loadEmailInboxAccountForInbox(
        row.projectId,
        connection.metadata.inbox_id,
      ).catch(() => null);
      return account?.connectionId === connection.connectionId;
    }
    if (channelPlatform(row.config) === 'phone' && typeof connection?.metadata.phone_number === 'string') {
      // A phone account is connected while it is its number's active account.
      const account = await loadPhoneNumberAccountForNumber(row.projectId, connection.metadata.phone_number).catch(() => null);
      return account?.connectionId === connection.connectionId;
    }
    return true;
  }
  if (row.providerType === 'composio') {
    return composioConnectionIsNoAuth(connection?.metadata) || composioConnectedAccountId(connection?.metadata) !== null;
  }
  if (!connection) return credentialExists(row.connectorId, userId);
  if (
    await connectionCredentialExists({ connectorId: row.connectorId, connectionId: connection.connectionId })
  ) {
    return true;
  }
  // `connection.isDefault` covers a PINNED default of any owner type (kept as
  // before). INVARIANT (2026-09-16, account_required rule): a project-owned
  // connection with nothing pinned ALSO inherits the legacy connector-level
  // credential when it is the connector's sole active project-owned row — see
  // `defaultConnectionIdForConnector`. A project connector with one shared
  // account keeps working exactly as before this change.
  const inheritsLegacyCredential =
    connection.isDefault ||
    (await connectionIsEffectiveProjectDefault(row.connectorId, connection.connectionId));
  return inheritsLegacyCredential && (await credentialExists(row.connectorId, userId));
}

/**
 * Resolve the one active connection this principal may use.
 *
 * Catalog discovery and call execution must use this same function. A session
 * with an explicit fail-closed scope cannot advertise a project-default connection
 * in the catalog and then lose it when the gateway resolves the call.
 */
export async function resolveActiveConnectorConnection(principal: ConnectorPrincipal, row: ConnectorRow) {
  // An agent given accounts on this connector (`agent_connector_access`) runs
  // only as those: the one the call names, else its default.
  const given = accessEntriesFor(deciderGrantOf(principal, row.slug), canonicalConnectorAlias(row.slug)).filter(
    (entry) => entry.connectionId !== null,
  );
  if (given.length > 0) return givenAccessConnection(principal, row, given);
  // Kortix Vault: the caller's own vault exists, and is the call's account
  // unless the call names another one.
  let account = principal.requestedConnectorAccount ?? null;
  if (row.providerType === 'mcp' && kortixAgentServiceForUrl(String((row.config as { url?: unknown } | null)?.url ?? '')) === 'vault') {
    const { ensureCallerVault } = await import('./kortix-agent/provision');
    account ??= await ensureCallerVault(principal, row);
  }
  const connection = await resolveSessionConnectorConnection({
    accountId: principal.accountId,
    projectId: row.projectId,
    sessionId: principal.sessionId,
    alias: row.slug,
    actingUserId: principal.userId,
    account,
    agentPrincipal: principal.agentPrincipal ?? null,
    // The caller just loaded this row (`loadConnectorBySlug`); the
    // project-default fallback re-selected it by alias — the duplicated
    // connector read per /call. Thread it; the fallback skips that select.
    connectorRow: row,
  });
  return connection?.status === 'active' ? connection : null;
}

/**
 * Giving an agent an account never widens who it acts for. A shared account
 * runs for any session of the agent. A member's private account runs only
 * for that member, in their own private session: never in a shared session,
 * an unattended run, or another person's session (the rule of
 * `connectionIsReachable`). Any other owner runs for nobody.
 */
async function givenAccountReachable(
  principal: ConnectorPrincipal,
  account: { ownerType: string; ownerId: string | null },
): Promise<boolean> {
  if (account.ownerType === 'project') return true;
  if (account.ownerType !== 'member' || !account.ownerId || !principal.sessionId) return false;
  const human = principal.agentPrincipal ? principal.agentPrincipal.onBehalfOfUserId : principal.userId;
  if (!human || human !== account.ownerId) return false;
  const [session] = await db
    .select({ visibility: projectSessions.visibility })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, principal.sessionId), eq(projectSessions.projectId, principal.projectId)))
    .limit(1);
  return session?.visibility === 'private';
}

/** The account an agent with access rows runs as, or null: not given, ambiguous, not active, or not reachable here. */
async function givenAccessConnection(
  principal: ConnectorPrincipal,
  row: ConnectorRow,
  given: readonly AgentConnectorAccessEntry[],
): Promise<ResolvedSessionConnectorConnection | null> {
  const accounts = await db
    .select({
      connectionId: connectorConnections.connectionId,
      label: connectorConnections.label,
      isDefault: connectorConnections.isDefault,
      ownerType: connectorConnections.ownerType,
      ownerId: connectorConnections.ownerId,
      status: connectorConnections.status,
      metadata: connectorConnections.metadata,
    })
    .from(connectorConnections)
    .where(
      and(
        eq(connectorConnections.connectorId, row.connectorId),
        inArray(
          connectorConnections.connectionId,
          given.flatMap((entry) => (entry.connectionId ? [entry.connectionId] : [])),
        ),
      ),
    );
  const pick = pickAccessAccount(given, principal.requestedConnectorAccount ?? null, accounts);
  if (pick.kind !== 'one') return null;
  const chosen = accounts.find((account) => account.connectionId === pick.connectionId);
  if (!chosen || chosen.status !== 'active') return null;
  if (!(await givenAccountReachable(principal, chosen))) return null;
  return {
    connectionId: chosen.connectionId,
    connectorId: row.connectorId,
    alias: canonicalConnectorAlias(row.slug),
    status: chosen.status,
    isDefault: chosen.isDefault,
    metadata: chosen.metadata ?? {},
    source: principal.requestedConnectorAccount ? 'request' : 'default',
    label: chosen.label,
    ownerType: chosen.ownerType,
  };
}

/**
 * Whether the agent's own `<slug>.<actionPath>` call with these args would run
 * without approval. `principal` is the one the agent's session token names
 * (`resolveTokenPrincipal`). The gateway's checks, in its order: the connector
 * is assigned to the agent (its own grant, its channel, or its spawn line's
 * inherited grants), enabled, has an active account this session may use, and
 * has the action. Then its policy layers (project, the policy set
 * `callPolicySetOf` resolves — the caller's own grant, else the nearest
 * ancestor's that reaches the connector, connector, `sensitive`, the default
 * mode), with the exact args. For a server post that stands in for that call.
 */
export async function connectorActionAlwaysRuns(input: {
  principal: ConnectorPrincipal;
  slug: string;
  actionPath: string;
  args: Record<string, unknown>;
}): Promise<boolean> {
  const { principal } = input;
  const alias = canonicalConnectorAlias(input.slug);
  if (!principalMayUseConnector(principal, alias)) return false;
  const [row] = await db
    .select()
    .from(connectors)
    .where(and(eq(connectors.projectId, principal.projectId), eq(connectors.slug, input.slug)))
    .limit(1);
  const connection = row?.enabled ? await resolveActiveConnectorConnection(principal, row) : null;
  if (!row || !connection) return false;
  // The same resolution the gateway's /call runs: the caller's own grant when
  // it reaches the connector, else the nearest ancestor's set — a server post
  // standing in for a delegated session answers to the set that session's own
  // call answers to, never to its own (unreaching) grant's map. With the
  // agent's access rows, the resolved account's own set decides, as in /call.
  const setName = callPolicySetOf(principal, alias, connection.connectionId)?.name ?? null;
  const [[action], connectorPolicies, projectPolicies, defaultMode, setPolicies] = await Promise.all([
    db
      .select({ risk: connectorActions.risk })
      .from(connectorActions)
      .where(and(eq(connectorActions.connectorId, row.connectorId), eq(connectorActions.path, input.actionPath)))
      .limit(1),
    loadConnectorPoliciesFor(row.connectorId),
    loadProjectPoliciesFor(principal.projectId),
    loadDefaultModeFor(principal.projectId),
    setName === null ? Promise.resolve(undefined) : loadConnectorPolicySetFor(row.connectorId, setName),
  ]);
  if (!action) return false;
  return (
    resolveEffectiveAction({
      fullPath: `${input.slug}.${input.actionPath}`,
      relPath: input.actionPath,
      projectPolicies,
      connectorPolicies,
      setPolicies: setPolicies ?? undefined,
      setMissing: setName !== null && !setPolicies,
      risk: action.risk as Risk,
      defaultMode,
      sensitive: (row.config as { sensitive?: unknown } | null)?.sensitive === true,
      args: input.args,
      argsAvailable: true,
    }).action === 'always_run'
  );
}

/** One stored rule row → the engine's `Policy`. `connector_policies`,
 *  `connector_project_policies` and a stored set's rules carry the same shape. */
export async function loadConnectorPoliciesFor(connectorId: string): Promise<Policy[]> {
  const rows = await db
    .select()
    .from(connectorPolicies)
    .where(eq(connectorPolicies.connectorId, connectorId));
  return rows.map(toPolicy);
}

/** `loadConnectorPoliciesFor`, batched over many connectors in one query
 *  instead of one `eq(connectorId, ...)` select per connector. */
export async function loadConnectorPoliciesForMany(
  connectorIds: readonly string[],
): Promise<Map<string, Policy[]>> {
  const map = new Map<string, Policy[]>();
  if (connectorIds.length === 0) return map;
  const rows = await db
    .select()
    .from(connectorPolicies)
    .where(inArray(connectorPolicies.connectorId, connectorIds));
  for (const r of rows) {
    const policy = toPolicy(r);
    const list = map.get(r.connectorId);
    if (list) list.push(policy);
    else map.set(r.connectorId, [policy]);
  }
  return map;
}

/**
 * A connector's policy set by name. `null` = the connector defines no such set
 * (or its stored rules are unreadable): the gateway blocks (`policy_set_missing`).
 */
export async function loadConnectorPolicySetFor(connectorId: string, name: string): Promise<Policy[] | null> {
  const [row] = await db
    .select({ policies: connectorPolicySets.policies })
    .from(connectorPolicySets)
    .where(and(eq(connectorPolicySets.connectorId, connectorId), eq(connectorPolicySets.name, name)))
    .limit(1);
  return row ? policiesOfStoredSet(row.policies) : null;
}

/** Every set of many connectors: connector id → set name → rules (null = unreadable). */
export async function loadConnectorPolicySetsForMany(
  connectorIds: readonly string[],
): Promise<Map<string, Map<string, Policy[] | null>>> {
  const map = new Map<string, Map<string, Policy[] | null>>();
  if (connectorIds.length === 0) return map;
  const rows = await db
    .select()
    .from(connectorPolicySets)
    .where(inArray(connectorPolicySets.connectorId, connectorIds));
  for (const r of rows) {
    const sets = map.get(r.connectorId) ?? new Map<string, Policy[] | null>();
    sets.set(r.name, policiesOfStoredSet(r.policies));
    map.set(r.connectorId, sets);
  }
  return map;
}

export async function loadDefaultModeFor(projectId: string): Promise<DefaultMode> {
  const [row] = await db
    .select({ defaultMode: connectorProjectSettings.defaultMode })
    .from(connectorProjectSettings)
    .where(eq(connectorProjectSettings.projectId, projectId))
    .limit(1);
  return (row?.defaultMode as DefaultMode) ?? 'allow_all';
}
