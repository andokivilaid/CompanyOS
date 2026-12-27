/**
 * Agents as principals.
 *
 * A GOVERNED agent session (non-null kortix.yaml grant, not the platform
 * `meta` coordinator) authorizes AS its agent's service account, never as the
 * human who launched it:
 *
 *   effective(agent, action) = agentListAllows(agent, action)        (kortix.yaml)
 *                            ∧ action ∈ ceiling(agent)              (IAM)
 *                            ∧ action ∉ HUMAN_ONLY
 *   project.read is always granted inside the agent's own workspace.
 *   An account-scope action is about the agent's own workspace (1:1).
 *
 * `ceiling(agent)` = the roles bound to the agent's service account (system
 * AND custom), or `AGENT_DEFAULT_CEILING` when nobody bound one. The launcher's
 * role and super-admin bit are not inputs.
 *
 * An ungoverned (null-grant) token — the `meta` coordinator, or a project
 * that declares no agents — authorizes as the person driving it, minus
 * HUMAN_ONLY. When nobody drives it, its token names the agent's own service
 * account (`tokenNamesItsAgent`) and it authorizes as that agent too, under
 * its list (none for a null grant) ∩ its ceiling: never as a person.
 *
 * This module holds the PURE decision. The engine wiring
 * lives in `authorize.ts` (step 5a); the credential classification in
 * `actor.ts` (`tokenCredential`).
 */
import { GRANTABLE_KORTIX_PERMISSIONS } from '@kortix/manifest-schema';
import { isMyKortixAgentName } from '@kortix/shared';
import { HUMAN_ONLY } from '@kortix/shared/workspace-actions';
import type { AgentGrant } from '@kortix/db';
import { agentListAllows } from './agent-scope';
import type { ScopeType } from './catalog';

/**
 * Actions no agent ever holds, whatever its grant or bound role says: the
 * HUMAN_ONLY set of `@kortix/shared/workspace-actions` (minting credentials,
 * moving money). One set for every agent session, inherited or governed;
 * `authorize` checks it above everything else (step 1b). Every other action,
 * workspace administration included, is an ordinary grantable permission.
 */
export const HUMAN_ONLY_ACTIONS: ReadonlySet<string> = HUMAN_ONLY;

/**
 * The ceiling of an agent whose service account has no role bound: every
 * grantable action, and the HUMAN_ONLY ones too. A HUMAN_ONLY action still
 * passes only on the run of a call a person approved (`humanApproved` below;
 * the agent rule gate always asks for it), so the ceiling does not decide it.
 * A role an admin binds to the agent lowers the ceiling as before.
 */
export const AGENT_DEFAULT_CEILING: ReadonlySet<string> = new Set([...GRANTABLE_KORTIX_PERMISSIONS, ...HUMAN_ONLY_ACTIONS]);

/** A grant the agent-principal model governs: non-null, and not `meta`. */
export function isGovernedAgentGrant(grant: AgentGrant | null | undefined): grant is AgentGrant {
  return grant != null && !isMyKortixAgentName(grant.agent);
}

export type AgentPrincipalReason =
  | 'role'
  | 'token_out_of_scope'
  | 'project_target_required'
  | 'agent_human_only_action'
  | 'agent_scope_insufficient'
  | 'agent_ceiling_insufficient';

export interface AgentPrincipalInput {
  action: string;
  scope: ScopeType;
  /** The project the verdict is about; null for an account-level question. */
  targetProjectId: string | null;
  /** The project the session token is bound to. */
  tokenProjectId: string | null;
  /** An account-scope action names the token's own workspace: the actor's
   *  account is the account of the token's workspace, and that workspace is
   *  not split_pending (design.md §3.2 C4). */
  accountInScope?: boolean;
  /** Null: an ungoverned agent that no person drives. Its list allows all. */
  grant: AgentGrant | null;
  /** A person approved this exact call (the run of a held call): a HUMAN_ONLY action passes. */
  humanApproved?: boolean;
  /** Does the agent's ceiling (bound roles, else the default) hold `action`? */
  ceilingAllows: (action: string) => boolean;
}

/**
 * THE agent decision. Order: scope → HUMAN_ONLY → own-project read → list →
 * ceiling. The agent rule gate (`middleware/agent-operation-gate.ts`) already
 * decided the request's operation by its rules; this answers every action a
 * handler asks, including one derived from the request content.
 */
export function agentPrincipalDecision(input: AgentPrincipalInput): {
  allowed: boolean;
  reason: AgentPrincipalReason;
} {
  const { action } = input;
  if (input.scope === 'account') {
    // The workspace's own account surface (members, roles, billing reads, …):
    // in scope for the token's own workspace, decided by list ∩ ceiling.
    if (!input.accountInScope || !input.tokenProjectId) return { allowed: false, reason: 'token_out_of_scope' };
  } else {
    if (!input.targetProjectId) return { allowed: false, reason: 'project_target_required' };
    if (!input.tokenProjectId || input.targetProjectId !== input.tokenProjectId) {
      return { allowed: false, reason: 'token_out_of_scope' };
    }
  }
  if (HUMAN_ONLY_ACTIONS.has(action) && !input.humanApproved) return { allowed: false, reason: 'agent_human_only_action' };
  if (action === 'project.read') return { allowed: true, reason: 'role' };
  if (!agentListAllows(input.grant, action)) return { allowed: false, reason: 'agent_scope_insufficient' };
  if (!input.ceilingAllows(action)) return { allowed: false, reason: 'agent_ceiling_insufficient' };
  return { allowed: true, reason: 'role' };
}

/** The token fields that say whether it names its own agent. */
export interface TokenPrincipal {
  serviceAccountId?: string | null;
  userId?: string | null;
  /** The session the token belongs to. Null for a workspace key. */
  sessionId?: string | null;
}

/**
 * A session token that names its own agent: its user is its service account.
 * Nobody drives the session (an unattended run, a sender who is no person),
 * so the agent acts as itself whatever its grant: My Kortix and an ungoverned
 * agent included.
 *
 * A bot's workspace key names a service account too, and no session. It is no
 * agent run: it holds the bot's bound roles and nothing else, never the
 * agent's default ceiling.
 */
export function tokenNamesItsAgent(token: TokenPrincipal | undefined): boolean {
  return Boolean(token?.sessionId && token.serviceAccountId) && token?.userId === token?.serviceAccountId;
}

/**
 * Does this token authorize as its agent? Yes for every governed grant bound
 * to a project, and for every session token that names its own agent
 * (`tokenNamesItsAgent`). There is one path: the per-project
 * `agent_principal` switch back to the launcher model is gone.
 */
export async function agentPrincipalModeFor(
  projectId: string | null | undefined,
  grant: AgentGrant | null | undefined,
  token?: TokenPrincipal,
): Promise<boolean> {
  return Boolean(projectId) && (isGovernedAgentGrant(grant) || tokenNamesItsAgent(token));
}

