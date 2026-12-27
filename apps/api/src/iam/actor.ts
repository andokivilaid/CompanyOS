/**
 * The structured principal the canonical engine authorizes.
 *
 * WHY THIS TYPE EXISTS. `authorizeV2(userId, accountId, action, target?,
 * actingTokenId?, requestCtx?)` takes the acting credential as an OPTIONAL
 * TRAILING ARGUMENT. Forgetting it does not fail to compile, does not throw,
 * and does not deny — it silently disables the token project-scope check and
 * the agent-grant fold, which is the documented root cause of the agent-grant
 * leak (`projects/lib/access.ts:485-488`: "a bare assertAuthorized would
 * silently no-op it, which is exactly how the per-route checks leaked the agent
 * grant") and of `/effective` answering differently from the real gate
 * (`accounts/iam/members.ts:443,548`).
 *
 * Folding the credential INTO the principal makes that omission impossible to
 * express: there is no `Actor` without a credential. It is built ONCE, in
 * `middleware/auth.ts`, from the branch that authenticated the request.
 */
import type { AgentGrant } from '@kortix/db';
import { createHash } from 'node:crypto';
import type { TokenBinding } from '../types';
import { loadServiceAccountActivation, loadServiceAccountActivations, loadTokenBinding, tokenCredential, type Actor, type Credential, type RequestContext } from './token-credential';
export { loadServiceAccountActivation, loadServiceAccountActivations, loadTokenBinding, tokenCredential };
export type { Actor, Credential, RequestContext };
export type { TokenBinding } from '../types';

/**
 * uuid5 namespace for a `pending` principal — the invitee of an
 * `account_invitations` row who holds project grants but has no auth uid yet.
 * MUST stay byte-identical to PENDING_NS in
 * packages/db/migrations/20260819015725000_rbac_backfill_role_assignments.concurrent.ts,
 * or the accept path will look up a principal the backfill never created.
 */
export const KORTIX_PENDING_PRINCIPAL_NAMESPACE = 'b8d1f9c6-0a7e-4a2f-9d3b-5e6c7a8b9c01';

/** RFC 4122 v5 (SHA-1) UUID, matching Postgres `uuid_generate_v5`. */
export function pendingPrincipalId(email: string): string {
  const ns = Buffer.from(KORTIX_PENDING_PRINCIPAL_NAMESPACE.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1')
    .update(ns)
    .update(Buffer.from(email.trim().toLowerCase(), 'utf8'))
    .digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A principal reference, in the canonical `role_assignments` vocabulary.
 *  `project` = everyone with access to the project `id`; it only ever holds
 *  object grants and is never an acting principal. `role` = whoever holds the
 *  role `id` (a config grant: Drive-style general access, AD40); it is never
 *  an acting principal and `resolvePrincipal` never reads it. */
export interface PrincipalRef {
  type: 'user' | 'group' | 'service_account' | 'pending' | 'project' | 'role';
  id: string;
}

/**
 * WHO the request authorizes as. Standing agent identity is opt-in: an
 * agent-session token names its agent's auto-provisioned service account, but
 * we authorize AS that service account only once an admin has actually assigned
 * it a role. Until then — and for every other credential — the acting principal
 * is the authenticated user. This mirrors `resolveActingActor`
 * (engine-v2.ts:493) exactly, including why the fallback exists: a freshly
 * provisioned, role-less agent must keep working, not collapse to deny-all.
 */
export function actingPrincipal(actor: Actor): PrincipalRef {
  const c = actor.credential;
  if (c.kind === 'agent_session' && (c.activated || c.agentPrincipal || c.serviceAccountKey)) {
    return { type: 'service_account', id: c.serviceAccountId };
  }
  if (c.kind === 'service_account') {
    return { type: 'service_account', id: c.serviceAccountId };
  }
  return { type: 'user', id: actor.userId };
}

/** The acting token id, when a token is acting. Undefined for jwt/sandbox. */
/**
 * The acting token and its binding, for the engine's token rules (steps 1c, 2
 * and 4 of `authorize`, and the project listing). A workspace-bound OAuth
 * token has no `account_tokens` row: its binding is the consent's workspace,
 * with no key scope and no agent grant, so a bound OAuth token is refused on
 * every other workspace exactly like a workspace key.
 */
export async function actingTokenBinding(actor: Actor): Promise<{ tokenId: string | undefined; binding: TokenBinding | null }> {
  const tokenId = actingTokenId(actor);
  if (tokenId) return { tokenId, binding: actor.validatedBinding?.tokenId === tokenId ? actor.validatedBinding : await loadTokenBinding(tokenId) };
  const c = actor.credential;
  if (c.kind === 'jwt' && c.boundWorkspaceId) {
    return {
      tokenId: `oauth-workspace:${c.boundWorkspaceId}`,
      binding: { projectId: c.boundWorkspaceId, agentGrant: null, serviceAccountId: null, sessionId: null, scopes: null },
    };
  }
  return { tokenId: undefined, binding: null };
}

export function actingTokenId(actor: Actor): string | undefined {
  const c = actor.credential;
  if (c.kind === 'pat' || c.kind === 'agent_session') return c.tokenId;
  if (c.kind === 'service_account') return c.serviceAccountId;
  return undefined;
}

/**
 * True when this request authorizes under the agent-principal model: an agent
 * session whose grant is governed.
 */
export function isAgentPrincipalActor(actor: Actor): boolean {
  return actor.credential.kind === 'agent_session' && actor.credential.agentPrincipal === true;
}

/**
 * The human an agent session acts on behalf of (spec §2.3), or null: an
 * unattended run, a session another human prompted, or any non-agent
 * credential. The value the auth middleware read for this request; null for
 * an actor built out of band, whose reader must read the token row itself.
 */
export function credentialOnBehalfOf(actor: Actor): string | null {
  return actor.credential.kind === 'agent_session' ? (actor.credential.onBehalfOfUserId ?? null) : null;
}

/**
 * True when the request runs inside an agent session: an `agent_session`
 * credential, or a token bound to a session or an agent grant that names no
 * service account (the My Kortix coordinator, or a session whose service
 * account could not be ensured). Those classify as `pat` and act as their
 * launcher, but they are agents: HUMAN_ONLY (C8) applies to them.
 */
export function isAgentSessionToken(actor: Actor, binding: TokenBinding | null): boolean {
  if (actor.credential.kind === 'agent_session') return true;
  if (actor.credential.kind !== 'pat' || !binding) return false;
  return (binding.sessionId ?? null) != null || binding.agentGrant != null;
}

/** The agent-session narrowing, or null when there is none. */
export function credentialAgentGrant(actor: Actor): AgentGrant | null {
  return actor.credential.kind === 'agent_session' ? actor.credential.agentGrant : null;
}


// ─── Building the actor ─────────────────────────────────────────────────────

// The request-to-Actor bridge (`buildActor`, `actorFor`, `actorOf`) reads the
// Hono context, so it lives in `middleware/actor.ts`. Re-exported here so every
// importer and every `mock.module('…/iam/actor')` keeps working.
export { buildActor, actorFor, actorOf } from '../middleware/actor';


/**
 * An Actor for a caller that carries NO Kortix credential of its own — a channel
 * webhook acting as the Kortix user a Slack/Teams identity is linked to, a
 * background job acting as a stored owner, an internal composite read.
 *
 * `jwt` is the honest classification: there is no token to scope, no agent grant
 * to intersect, and the account-MFA gate applies exactly as it would in the
 * browser. It is NOT a widening — an out-of-band caller previously reached
 * `authorizeV2` with `actingTokenId` omitted, which is the same authority with
 * none of the type safety.
 */
export function actorForUser(userId: string, accountId: string, ctx: Actor['ctx'] = {}): Actor {
  return { userId, accountId, credential: { kind: 'jwt' }, ctx };
}

/**
 * An Actor for a caller identified by an acting TOKEN id resolved out of band —
 * the git proxy (which authenticates a `kortix_pat_`/session token itself), the
 * connector runtime, and the project-resource list filters that thread
 * `actingTokenId` through their own context object.
 *
 * Passing `tokenId: null | undefined` degrades to `actorForUser`, which is what
 * those call sites already did implicitly by omitting the trailing argument —
 * the difference is that here it is a visible, typed decision.
 */
export async function actorForToken(
  userId: string,
  accountId: string,
  tokenId: string | null | undefined,
  opts: {
    sessionId?: string | null;
    ctx?: Actor['ctx'];
    /** The token's row as the caller just read it (`validateAccountTokenById`), instead of the memo. */
    known?: TokenBinding;
  } = {},
): Promise<Actor> {
  if (!tokenId) return actorForUser(userId, accountId, opts.ctx ?? {});
  return {
    userId,
    accountId,
    credential: await tokenCredential(tokenId, accountId, opts.sessionId ?? null, opts.known, userId),
    ctx: opts.ctx ?? {},
  };
}

/**
 * An Actor for a direct service-account bearer resolved out of band. Fail-closed
 * by construction: no membership baseline, authority is exactly its own
 * assignments.
 */
export function actorForServiceAccount(serviceAccountId: string, accountId: string): Actor {
  return {
    userId: serviceAccountId,
    accountId,
    credential: { kind: 'service_account', serviceAccountId },
    ctx: {},
  };
}

