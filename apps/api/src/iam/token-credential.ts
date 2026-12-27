/**
 * Token-to-credential classification and the caches it reads. Leaf module:
 * imported by both `iam/actor.ts` and `middleware/actor.ts`, so it imports
 * neither (breaking the runtime import cycle between them).
 */
import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { accountTokens, iamRoles, readStoredAgentGrant, roleAssignments, serviceAccounts, type AgentGrant } from '@kortix/db';
import { db } from '../shared/db';
import { ttlMemo } from '../shared/ttl-memo';
import { registerPrincipalScopedMemo } from './cache-invalidation';
import { agentPrincipalModeFor } from './agent-principal';
import { AGENT_DEFAULT_ROLE_KEY, agentMemberFallback } from './agent-default-role';
import type { TokenBinding } from '../types';
import { readKeyScopes } from './key-scope';

/**
 * How the request authenticated. One variant per branch of
 * `middleware/auth.ts` — there is no sixth way into the API.
 */
export type Credential =
  /** Supabase JWT (browser / dashboard), or an OAuth access token acting as
   *  its person. No agent grant; the only credential the account-MFA gate
   *  applies to. `boundWorkspaceId`: the OAuth consent named one workspace,
   *  and the engine confines the token to it like a workspace key
   *  ({@link actingTokenBinding}). */
  | { kind: 'jwt'; boundWorkspaceId?: string }
  /** A human's CLI Personal Access Token. `projectId` non-null = bound to one
   *  project and refused everywhere else. */
  | { kind: 'pat'; tokenId: string; projectId: string | null }
  /** An agent session's connector token: a PAT whose account_tokens row names a
   *  service account. `activated` = an admin has assigned that service account
   *  a role, which is the OPT-IN that makes the session authorize AS the agent
   *  instead of as its launcher. `agentGrant` is the kortix.yaml narrowing that
   *  intersects the role verdict. */
  | {
      kind: 'agent_session';
      tokenId: string;
      projectId: string | null;
      sessionId: string | null;
      agentGrant: AgentGrant | null;
      serviceAccountId: string;
      activated: boolean;
      /** The grant is governed: the session authorizes AS the agent, capped
       *  by its ceiling, never as the launcher. Optional so a literal built
       *  by an older caller reads as ungoverned. */
      agentPrincipal?: boolean;
      /** The human this session acts on behalf of, or null for an unattended
       *  run or once another human prompted it (spec §2.3). Decides personal
       *  resources only, never shared authority. */
      onBehalfOfUserId?: string | null;
      /** A workspace key that acts as this service account (an agent key or
       *  a bot key, design.md §3.2 C4b): no session. It always authorizes AS
       *  the service account, never as the person who minted it, whether or
       *  not a role is bound. Optional so an older literal reads as a session. */
      serviceAccountKey?: boolean;
    }
  /** A direct `kortix_sa_` bearer. Fail-closed: no membership baseline, no
   *  built-in role, authority is exactly its own assignments. */
  | { kind: 'service_account'; serviceAccountId: string }
  /** A sandbox token (`kortix_sb_`) on one of the path-allowlisted routes.
   *  Carries no IAM identity — `userId` is the ACCOUNT id, so it resolves to no
   *  principal and is denied `not_a_member` by every gate, exactly as today. */
  | { kind: 'sandbox' };

/**
 * Per-request context surfaced from middleware: caller IP and MFA AAL.
 *
 * Optional everywhere — a call site that does not have the data omits it. It is
 * folded into the authorize() cache key so two requests under the same user but
 * with different IP / AAL never share a verdict.
 *
 * Lived in `iam/engine.ts` until the cutover deleted that module; it is the one
 * type the retired V1 engine's public surface still had a caller for.
 */
export interface RequestContext {
  /** Caller's source IP, per the trusted-proxy rule in shared/client-ip.ts. */
  ip?: string;
  /** JWT's `aal` claim — 'aal1' = password-only, 'aal2' = MFA-verified. */
  mfaAal?: string;
  /** The held call a person approved, when this request is its run: one HUMAN_ONLY action passes. */
  approvedExecutionId?: string;
}

export interface Actor {
  /** The authenticated identity: an auth uid, or a service-account id for the
   *  two service-account credentials. NOT necessarily the acting principal —
   *  see `actingPrincipal`. */
  userId: string;
  accountId: string;
  credential: Credential;
  validatedBinding?: TokenBinding & { tokenId: string };
  ctx: RequestContext;
}


// ─── Token binding ──────────────────────────────────────────────────────────

const TTL_MS = (() => {
  const raw = Number(process.env.IAM_CACHE_TTL_MS);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 15_000;
})();

export type { TokenBinding } from '../types';

/**
 * `account_tokens` row for the acting token. Positive-only cache: a token row
 * that is missing must never be remembered as missing (a just-minted token has
 * to work on its very next request), and revocation is enforced upstream by
 * `validateAccountToken` at auth time.
 *
 * NOTE the pre-existing hazard this inherits: `project_id` is immutable after
 * mint, but `agent_grant` on the same row IS rewritten by
 * `remintSessionAgentGrant`, so a re-mint can lag one TTL window on a replica
 * that did not perform the write (engines.md §23). The writing replica drops
 * the rewritten tokens' entries before it re-plans the session's box from the
 * new grant. The other replicas are unchanged here on purpose — fixing them
 * is a separate decision with its own latency cost.
 */
const loadTokenBinding = ttlMemo({
  ttlMs: TTL_MS,
  keyFn: (tokenId: string) => tokenId,
  loader: async (tokenId: string): Promise<TokenBinding | null> => {
    const [row] = await db
      .select({
        projectId: accountTokens.projectId,
        agentGrant: accountTokens.agentGrant,
        serviceAccountId: accountTokens.serviceAccountId,
        sessionId: accountTokens.sessionId,
        scopes: accountTokens.scopes,
      })
      .from(accountTokens)
      .where(eq(accountTokens.tokenId, tokenId))
      .limit(1);
    return row
      ? {
          projectId: row.projectId,
          agentGrant: readStoredAgentGrant(row.agentGrant),
          serviceAccountId: row.serviceAccountId ?? null,
          sessionId: row.sessionId ?? null,
          scopes: readKeyScopes(row.scopes),
        }
      : null;
  },
  shouldCache: (row) => row !== null,
});

export { loadTokenBinding };

/** The live role bindings of service accounts: what {@link activationOf} reads. */
const liveRoleBindings = (serviceAccountIds: readonly string[], accountId: string) =>
  db
    .select({ principalId: roleAssignments.principalId, roleAccountId: iamRoles.accountId, key: iamRoles.key })
    .from(roleAssignments)
    .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(
      and(
        eq(roleAssignments.principalType, 'service_account'),
        serviceAccountIds.length === 1 ? eq(roleAssignments.principalId, serviceAccountIds[0]!) : inArray(roleAssignments.principalId, [...serviceAccountIds]),
        eq(roleAssignments.accountId, accountId),
        // A role binding, not an object grant: sharing a secret or an account
        // with the agent must not swap its default ceiling for bound roles
        // that never include object grants (authorize.ts step 5a).
        isNull(roleAssignments.objectType),
        or(isNull(roleAssignments.expiresAt), gt(roleAssignments.expiresAt, sql`now()`)),
      ),
    );

/** Activation from an active service account's live role bindings (the one rule of the single and the batched read). */
async function activationOf(serviceAccountId: string, accountId: string, rows: ReadonlyArray<{ roleAccountId: string | null; key: string }>): Promise<boolean> {
  // AD86: the `agent-default` system role names the default ceiling; holding it is holding no role.
  if (rows.some((row) => row.roleAccountId !== null || row.key !== AGENT_DEFAULT_ROLE_KEY)) return true;
  if (rows.length > 0) return false;
  // No live role row at all: with `path_access` on the agent is a `member` (fail closed), bound like one.
  return (await agentMemberFallback(serviceAccountId, accountId)) !== null;
}

/**
 * Is this service account ACTIVATED — has an admin bound it to any live role?
 * Object grants (a secret or an account shared with the agent) do not count.
 *
 * Deliberately an existence probe, not "does it hold any action": binding an
 * agent to a zero-permission role is how an admin pins it to deny-by-default,
 * and that must read differently from "nobody has managed this agent", which
 * falls back to the launching user. Expiry is respected for the same reason
 * engine-v2.ts:266 respects it — an expired-only binding would otherwise read
 * as activated with zero permissions, i.e. a permanently bricked agent.
 */
const loadServiceAccountActivation = ttlMemo({
  ttlMs: TTL_MS,
  keyFn: (serviceAccountId: string, accountId: string) => `${serviceAccountId}|${accountId}`,
  loader: async (serviceAccountId: string, accountId: string): Promise<boolean> => {
    const [sa] = await db
      .select({ id: serviceAccounts.serviceAccountId })
      .from(serviceAccounts)
      .where(
        and(
          eq(serviceAccounts.serviceAccountId, serviceAccountId),
          eq(serviceAccounts.accountId, accountId),
          eq(serviceAccounts.status, 'active'),
        ),
      )
      .limit(1);
    if (!sa) return false;
    return activationOf(serviceAccountId, accountId, await liveRoleBindings([serviceAccountId], accountId));
  },
  // Never cache "not activated": assigning an agent its first role must take
  // effect on the next request, exactly like granting a member access does.
  shouldCache: (activated) => activated,
});
registerPrincipalScopedMemo(loadServiceAccountActivation);

export { loadServiceAccountActivation };

/**
 * {@link loadServiceAccountActivation} of many service accounts of one
 * account, in two statements however many there are. "Not activated" is
 * never cached, and every agent of a workspace in view mode holds only
 * `agent-default`: a read that asks it once per agent pays two statements
 * per agent on every request.
 */
export async function loadServiceAccountActivations(serviceAccountIds: readonly string[], accountId: string): Promise<Map<string, boolean>> {
  const ids = [...new Set(serviceAccountIds)];
  const out = new Map<string, boolean>();
  if (ids.length === 0) return out;
  const [active, rows] = await Promise.all([
    db
      .select({ id: serviceAccounts.serviceAccountId })
      .from(serviceAccounts)
      .where(and(inArray(serviceAccounts.serviceAccountId, ids), eq(serviceAccounts.accountId, accountId), eq(serviceAccounts.status, 'active'))),
    liveRoleBindings(ids, accountId),
  ]);
  const live = new Set(active.map((row) => row.id));
  const byAccount = new Map<string, Array<{ roleAccountId: string | null; key: string }>>();
  for (const row of rows) byAccount.set(row.principalId, [...(byAccount.get(row.principalId) ?? []), row]);
  await Promise.all(ids.map(async (id) => out.set(id, live.has(id) ? await activationOf(id, accountId, byAccount.get(id) ?? []) : false)));
  return out;
}

/**
 * Classify a token id into its credential variant. Shared by `buildActor` and
 * `actorForToken` so a token authenticates to the SAME authority whether it
 * arrived on a Hono request or was resolved out of band (the git proxy, the
 * connector runtime, the project-resource list filter).
 */
export async function tokenCredential(
  tokenId: string,
  accountId: string,
  sessionId: string | null,
  /** The token's row as this request already read it, when it did. */
  known?: TokenBinding,
  /** The token's user as this request authenticated it: a token that names
   *  its own service account authorizes as its agent, whatever its grant. */
  userId?: string,
): Promise<Credential> {
  const binding = known ?? (await loadTokenBinding(tokenId));
  const serviceAccountId = binding?.serviceAccountId ?? null;
  if (serviceAccountId) {
    // A key that names a service account and no session (`sessionId` read from
    // the row; the request's own value when the seeded binding lacks it).
    const tokenSessionId = binding?.sessionId !== undefined ? binding.sessionId : sessionId;
    const [activated, agentPrincipal] = await Promise.all([
      accountId ? loadServiceAccountActivation(serviceAccountId, accountId) : Promise.resolve(false),
      agentPrincipalModeFor(binding?.projectId ?? null, binding?.agentGrant ?? null, { serviceAccountId, userId, sessionId: tokenSessionId }),
    ]);
    return {
      kind: 'agent_session',
      tokenId,
      projectId: binding?.projectId ?? null,
      sessionId,
      serviceAccountKey: tokenSessionId == null,
      agentGrant: binding?.agentGrant ?? null,
      serviceAccountId,
      activated,
      agentPrincipal,
      // Fresh from this request's auth read; null out of band, where readers
      // that need it read the token row themselves (git-proxy/audit.ts).
      onBehalfOfUserId: known?.onBehalfOfUserId ?? null,
    };
  }
  // A null binding for a PAT means the token row is gone (revoked). Keeping
  // projectId null here would WIDEN it; `authorize` denies a PAT whose binding
  // is missing, which is why the binding itself is re-read there.
  return { kind: 'pat', tokenId, projectId: binding?.projectId ?? null };
}
