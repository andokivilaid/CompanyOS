/**
 * The ONE connector access predicate for a connector principal.
 *
 * Three inputs decide whether a principal may reach a connector:
 *
 *   1. The agent grant on its session token (`agentMayUseConnector`) — the
 *      per-agent `connectors:` list from `kortix.yaml`.
 *   2. The session's ORIGINATING CHANNEL. A session that Slack (or Teams, or
 *      email) created exists to answer on that channel; the channel connector
 *      is the agent's only way to report anything — including that its other
 *      connectors are gone. It is therefore reachable regardless of the grant.
 *      INC-2026-09-08-CONNECTOR-GATEWAY: a grant that collapsed to `[]` took
 *      the Slack connector down with everything else and left the agent mute.
 *   3. Kortix Vault, for every agent: the vault accounts' sharing decides
 *      which vault it reaches (`isPerCallerConnectorSlug`). With `kortix_v2_ux`
 *      on, an agent whose own capability list leaves one of these out
 *      (`withheldCapabilities`, kortix-agent/agent-capabilities.ts) never
 *      reaches it, whatever its grant, its channel or its spawn line say.
 *   4. The SPAWN LINE. A built-in, fork or inline subagent runs as its
 *      parent's agent, so it inherits what the line above it could reach
 *      (KRTX-4643): the ancestors' stored grants of the SAME agent, nearest
 *      parent first (`inheritedGrants`). A child that runs as a different
 *      named agent uses only its own grant (`inheritableGrants`): every
 *      principal holds its own access and asks for what it lacks.
 *
 * The channel allowance is deliberately narrow: only the channel connector(s)
 * for the platform that created THIS session or an ancestor, resolved
 * server-side from `project_sessions.metadata.source` — never from the
 * request.
 */
import { KORTIX_CONNECTOR_SLUG } from '../iam/kortix-rules';
import { TOOLBOX_CONNECTOR_SLUG } from './kortix-agent/host';
import type { AgentGrant } from '@kortix/db';
import { isMyKortixAgentName } from '@kortix/shared';
import { accessPolicySet } from '../iam/agent-connector-access';
import { agentMayUseConnector, agentPolicySet } from '../iam/agent-scope';
import { canonicalConnectorAlias } from '../shared/connector-alias';
import type { CallPolicySet } from './gateway';
import { isPerCallerConnectorSlug } from './kortix-agent/host';
import type { BotCapability } from '@kortix/api-contract';
import { capabilityOfConnectorSlug } from './kortix-agent/agent-capabilities';
import { requestAccessFields } from '../iam/request-access';

export interface ConnectorAccessPrincipal {
  agentGrant?: AgentGrant | null;
  /** Canonical slugs of the channel connector(s) that created this session. */
  channelConnectorSlugs?: readonly string[];
  /** The stored agent grant of every ancestor on this session's spawn line,
   *  nearest parent first (see `sessionConnectorLineage`). */
  inheritedGrants?: readonly (AgentGrant | null)[];
  /**
   * The capabilities the caller session's agent may not use although their
   * workspace flag is on (`sessionWithheldCapabilities`,
   * kortix-agent/agent-capabilities-db.ts). Absent or empty: no per-agent limit.
   */
  withheldCapabilities?: readonly BotCapability[];
}

/** `slug` MUST be canonical (`canonicalConnectorAlias`). */
export function principalMayUseConnector(
  principal: ConnectorAccessPrincipal,
  slug: string,
): boolean {
  // The platform connectors (the Kortix API, Kortix Toolbox): their own rules decide, never the connector list.
  if (slug === KORTIX_CONNECTOR_SLUG || slug === TOOLBOX_CONNECTOR_SLUG) return true;
  // A capability the caller's agent does not hold is closed to it before any other rule.
  const capability = capabilityOfConnectorSlug(slug);
  if (capability && principal.withheldCapabilities?.includes(capability)) return false;
  if (agentMayUseConnector(principal.agentGrant ?? null, slug)) return true;
  if (principal.channelConnectorSlugs?.includes(slug)) return true;
  // Kortix Vault: the vault accounts' sharing decides who reaches what, so no grant is needed.
  if (isPerCallerConnectorSlug(slug)) return true;
  // An ancestor entry that could not be read (its token was revoked or its
  // session deleted) is no grant, not "no restriction": it hands nothing
  // down. Only the caller's OWN null grant means an ungoverned project.
  return inheritableGrants(principal).some((grant) => agentMayUseConnector(grant, slug));
}

/**
 * The ancestor grants a caller may use: only those of its OWN agent. A
 * built-in, a fork or an inline child runs as its parent's agent
 * (kortixd `cloud-subagent.ts`), so it keeps the line's reach. A child that
 * runs as a different named agent holds its own access: it uses its own grant
 * and asks for what it lacks, never the parent's.
 */
function inheritableGrants(p: Pick<ConnectorAccessPrincipal, 'agentGrant' | 'inheritedGrants'>): AgentGrant[] {
  const own = p.agentGrant?.agent ?? null;
  return (p.inheritedGrants ?? []).filter((grant): grant is AgentGrant => grant != null && (own === null || grant.agent === own));
}

/**
 * The policy set the caller runs under on this connector. The reconciled
 * session grant on the principal decides: the caller's own grant when it
 * reaches the connector (its set, else the base rules), else the nearest
 * inherited grant that reaches it — an inherited call answers to the same set
 * its parent's own calls answer to. A caller without a grant (PAT, dashboard,
 * trigger poll) gets the base rules. The request body never selects a set.
 * The `/call` route and the held-call run both use it.
 */
export function callPolicySetOf(
  p: Pick<ConnectorAccessPrincipal, 'agentGrant' | 'inheritedGrants'>,
  connectorSlug: string,
  /** The account the call runs as, once resolved: with access rows, its row's set decides. */
  connectionId?: string | null,
): CallPolicySet | null {
  const slug = canonicalConnectorAlias(connectorSlug);
  const grant = deciderGrantOf(p, slug);
  if (!grant) return null;
  const byAccount = connectionId === undefined ? null : accessPolicySet(grant, slug, connectionId);
  const name = byAccount?.given ? byAccount.policySet : agentPolicySet(grant, slug);
  return name === null ? null : { name, agent: grant.agent, manifestCommit: grant.manifestCommit ?? null };
}

/**
 * The grant that decides a call on this connector: the caller's own when it
 * reaches the connector, else the nearest inherited one that does. Its access
 * rows (if any) pick the account and the rule set.
 */
export function deciderGrantOf(
  p: Pick<ConnectorAccessPrincipal, 'agentGrant' | 'inheritedGrants'>,
  connectorSlug: string,
): AgentGrant | null {
  const slug = canonicalConnectorAlias(connectorSlug);
  const grant = p.agentGrant ?? null;
  if (grant && agentMayUseConnector(grant, slug)) return grant;
  for (const inherited of inheritableGrants(p)) {
    if (agentMayUseConnector(inherited, slug)) return inherited;
  }
  return null;
}

export type ConnectorDenialReason =
  | 'connector_not_assigned'
  /**
   * The caller's agent does not hold the capability this connector belongs to
   * (`withheldCapabilities`). The agent's capability list decides, not a
   * grant, so the body carries no ask.
   */
  | 'connector_capability_withheld'
  | 'connector_not_found'
  | 'connector_not_connected'
  /**
   * An account on the connector is signed in, but this caller (its agent, its
   * session) cannot reach it. Not `connector_not_connected`: a new sign-in
   * would only add a duplicate account. The account's owner shares it.
   */
  | 'connector_not_shared'
  | 'connector_disabled'
  | 'action_not_found'
  /**
   * THE RULE (2026-09-16): several accounts are reachable, none was named,
   * and none is pinned. A silent tie-break here is a guess with real
   * consequences (mail from the wrong mailbox) — the call is denied instead,
   * naming every account the caller could pass or pin.
   */
  | 'account_required';

/**
 * The body a denied call answers with. `reason` is the stable machine code the
 * CLI/MCP surface already keys on; the rest is what an agent needs to fix or
 * escalate the denial instead of guessing (action item 5 of the incident):
 * which agent was checked, what it holds, which manifest revision that came
 * from, and one sentence on what to do.
 */
export function connectorDenialBody(
  reason: ConnectorDenialReason,
  input: {
    principal?: ConnectorAccessPrincipal;
    connector: string;
    action?: string | null;
    /**
     * A hosted authorization link for `connector_not_connected`, when one can
     * be built for this connector and caller.
     *
     * The agent surfaces it verbatim and the web transcript turns a
     * `/connect/<token>` url into the one-click Connect button
     * (`parseSetupLinkHref` → `SetupLinkButton`). This is the whole remedy for
     * an unconnected connector: the turn is no longer refused up front, so the
     * denial itself has to carry the fix.
     */
    connectUrl?: string | null;
    /** The account name the caller asked to run as, when it named one. */
    requestedAccount?: string | null;
    /** The account names that WERE available, so the retry can be right. */
    availableAccounts?: readonly string[];
    /** `action_not_found`: the connector's closest action paths, best first. */
    suggestions?: readonly string[];
    /** `connector_not_shared`: the signed-in account the caller is not in the audience of. */
    connectionId?: string | null;
  },
): Record<string, unknown> {
  const grant = input.principal?.agentGrant ?? null;
  // A withheld capability closes the connector before the grant is read
  // (`principalMayUseConnector`): name that, not a missing grant.
  const capability = capabilityOfConnectorSlug(canonicalConnectorAlias(input.connector));
  const withheld =
    reason === 'connector_not_assigned' && capability != null && (input.principal?.withheldCapabilities ?? []).includes(capability);
  if (withheld) reason = 'connector_capability_withheld';
  // `reason` stays for clients that predate `code`.
  const base = {
    ok: false as const,
    status: 'denied' as const,
    reason,
    code: reason,
    connector: input.connector,
    ...(input.action ? { action: input.action } : {}),
  };
  switch (reason) {
    case 'connector_capability_withheld':
      return {
        ...base,
        agent: grant?.agent ?? null,
        capability,
        hint: `${grant?.agent ? `Agent "${grant.agent}"` : 'This agent'} does not have the "${capability}" capability, so it cannot use connector "${input.connector}". A person turns the capability on for the agent on its Kortix page. Do not start another agent for this call.`,
      };
    case 'connector_not_assigned': {
      const ask = requestAccessFields('connector', canonicalConnectorAlias(input.connector));
      return {
        ...base,
        ...ask,
        agent: grant?.agent ?? null,
        granted: grant ? grant.connectors : 'all',
        manifest_revision: grant?.manifestRevision ?? null,
        manifest_commit: grant?.manifestCommit ?? null,
        hint: !grant
          ? `Connector "${input.connector}" is not assigned to this principal.`
          : isMyKortixAgentName(grant.agent)
            // A session minted before My Kortix held every connector: its next prompt re-mints the grant.
            ? `This session's grant predates My Kortix holding every connector. Send another message so the session re-reads its grant, then call "${input.connector}" again. Do not start another agent for this call.`
            : `Agent "${grant.agent}" is not granted connector "${input.connector}". Ask for it: ${ask.ask}. Once a person approves, call it again. Do not start another agent for this call: a delegate runs with its own agent's connectors, not with a grant this agent lacks.`,
      };
    }
    case 'connector_not_connected': {
      // Three different situations behind one reason, and naming the wrong one
      // sends the agent (and the human) down the wrong remedy.
      const named = input.requestedAccount?.trim();
      const available = input.availableAccounts ?? [];
      if (named && available.length > 0) {
        return {
          ...base,
          requested_account: named,
          available_accounts: [...available],
          hint:
            `Connector "${input.connector}" has no account named "${named}". ` +
            `Available: ${available.map((name) => `"${name}"`).join(', ')}. ` +
            `Retry with one of those, or omit \`account\` for the default.`,
        };
      }
      return {
        ...base,
        ...(input.connectUrl ? { connect_url: input.connectUrl } : {}),
        ...(named ? { requested_account: named } : {}),
        hint: input.connectUrl
          ? `Connector "${input.connector}" has no connected account yet. Give the human this link so they can authorize it, then retry: ${input.connectUrl}`
          : `Connector "${input.connector}" exists in this project but has no usable connection for this session: no credential is stored, or the app was never authorized. Run \`kortix connectors connect ${input.connector}\` or add its credential, then retry.`,
      };
    }
    case 'connector_not_shared': {
      // No `connect_url`: a sign-in here only adds a duplicate account.
      const agent = grant?.agent ?? null;
      // My Kortix acts as the person, so the person is who it is shared with.
      const audience = agent && !isMyKortixAgentName(agent) ? `agent "${agent}"` : 'this session';
      const target = agent && !isMyKortixAgentName(agent) ? `agent "${agent}"` : 'you';
      // Approving a request for the account's id adds the caller to its audience.
      const ask = input.connectionId ? requestAccessFields('connector', input.connectionId) : null;
      return {
        ...base,
        ...(ask ?? {}),
        ...(input.connectionId ? { connection_id: input.connectionId } : {}),
        ...(input.requestedAccount?.trim() ? { requested_account: input.requestedAccount.trim() } : {}),
        hint:
          `Connector "${input.connector}" has a signed-in account, but it is not shared with ${audience}. ` +
          (ask
            ? `Ask for it: ${ask.ask}. The account's owner or a workspace admin approves it, then retry. `
            : `Ask the account's owner (a workspace admin for a shared account) to share it with ${target} or the workspace ` +
              `in Settings → Connectors → ${input.connector}, then retry. `) +
          `An account shared only with specific people runs only ` +
          `in a private session: a session shared with the workspace cannot use it unless it is shared with the session's agent. ` +
          `Do not start a new sign-in: it adds a duplicate account.`,
      };
    }
    case 'account_required':
      return {
        ...base,
        available_accounts: [...(input.availableAccounts ?? [])],
        default_account: null,
        hint:
          `Several accounts are connected to "${input.connector}"; pass ` +
          `account:<label|id|me|project>, or pin one with \`kortix connectors ` +
          `accounts ${input.connector} --default <label>\`.`,
      };
    case 'connector_disabled':
      return {
        ...base,
        hint: `Connector "${input.connector}" is declared but disabled in this project.`,
      };
    case 'connector_not_found':
      return {
        ...base,
        hint: `No connector "${input.connector}" is declared in this project's kortix.yaml. Run \`kortix connectors ls\` to see what exists, or \`kortix connectors add\` to declare it.`,
      };
    case 'action_not_found': {
      const suggestions = input.suggestions ?? [];
      const list = `Run \`kortix connectors show ${input.connector}\` to list its actions.`;
      return {
        ...base,
        ...(suggestions.length > 0 ? { did_you_mean: [...suggestions] } : {}),
        hint:
          suggestions.length > 0
            ? `Unknown action ${input.action ?? ''} on connector "${input.connector}". Did you mean ` +
              `${suggestions.map((path) => `${input.connector}.${path}`).join(', ')}? ` +
              `Call it as \`kortix connectors call ${input.connector} ${suggestions[0]}\`. ${list}`
            : `Connector "${input.connector}" has no action "${input.action ?? ''}". ${list}`,
      };
    }
  }
}
