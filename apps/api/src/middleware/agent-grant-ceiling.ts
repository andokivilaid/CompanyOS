/**
 * The grant-escalation gate as route handlers call it: the governed agent
 * writer read off the request. The escalation rule is `assertNoGrantEscalationBy`
 * in `iam/agent-grant-ceiling.ts`. Route handlers import these names from here:
 * that module does not re-export them, so the worker never loads this one.
 *
 * A module of its own, apart from `agent-scope.ts`: `iam/agent-scope.ts`
 * re-exports that one, and an import of the IAM engine from there would load
 * it into every suite that mocks `iam/actor` with a partial shape.
 */
import type { Context } from 'hono';
import type { AgentGrant } from '@kortix/db';
import type { Actor } from '../iam/actor';
import { assertCallerGivesOnlyWhatItHolds, assertNoGrantEscalationBy, type GovernedAgentWriter } from '../iam/agent-grant-ceiling';
import { getAgentGrant } from './agent-scope';

/** A governed agent principal: authorizes as its own service account (agent_principal on, non-null grant). */
export function isGovernedAgentWriter(c: Context): boolean {
  const credential = (c.get('actor') as Actor | undefined)?.credential as
    | { kind?: string; agentPrincipal?: boolean }
    | undefined;
  return credential?.kind === 'agent_session' && credential.agentPrincipal === true && getAgentGrant(c) !== null;
}

/** The governed writer `assertNoGrantEscalationBy` bounds, or null for every other caller. */
export function governedAgentWriter(c: Context): GovernedAgentWriter | null {
  if (!isGovernedAgentWriter(c)) return null;
  return { actor: c.get('actor') as Actor, grant: getAgentGrant(c)! };
}

/**
 * The grant ceiling of a route's own commit (on git; on the config volume
 * the write path runs it, `apply-change.ts` check 4). A governed agent
 * grants only what it holds: 403 `agent_grant_escalation` when the write
 * gives any agent a permission, connector, secret or App the writer does not
 * hold. Every other caller, a person included, gives an agent or the
 * `default` session only the Kortix permissions it holds: 403
 * `grant_exceeds_own_access` (`assertCallerGivesOnlyWhatItHolds`).
 */
export async function assertNoGrantEscalation(
  c: Context,
  /** The route's actor for the workspace's account (`loadProjectForUser`): the request's own actor may name no account. */
  actor: Actor,
  projectId: string,
  before: Map<string, AgentGrant>,
  after: Map<string, AgentGrant>,
): Promise<void> {
  const governed = governedAgentWriter(c);
  if (governed) return assertNoGrantEscalationBy(governed, projectId, before, after);
  await assertCallerGivesOnlyWhatItHolds(actor, projectId, before, after);
}
