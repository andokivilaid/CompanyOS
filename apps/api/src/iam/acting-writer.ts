/**
 * Who a write records as its author: the acting principal.
 *
 * A governed agent session, a session nobody drives, an activated agent and
 * an agent or bot key act as their service account. A resource such a caller
 * creates (an App, a deployment, a trigger, a secret, a connection, a child
 * session) is the agent's, never the person it acts for: that person is only
 * who asked (`on_behalf_of`). Every other credential writes as its user.
 *
 * A namespace import, not a named one: suites that stub `./actor` with an
 * explicit export list would otherwise fail to link on a name they omit.
 */
import * as iamActor from './actor';
import type { AgentGrant } from '@kortix/db';
import type { Actor } from './actor';

export function actingWriterId(loaded: { userId: string; actor?: Actor | null }): string {
  return loaded.actor ? iamActor.actingPrincipal(loaded.actor).id : loaded.userId;
}

/** The acting agent of `actor`: its service account and grant, or null for a person (My Kortix included). */
export function actingAgentOf(actor: Actor | null | undefined): { serviceAccountId: string; grant: AgentGrant | null } | null {
  if (!actor) return null;
  const principal = iamActor.actingPrincipal(actor);
  if (principal.type !== 'service_account') return null;
  const c = actor.credential;
  return { serviceAccountId: principal.id, grant: c.kind === 'agent_session' ? c.agentGrant : null };
}
