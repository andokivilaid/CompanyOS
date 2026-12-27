import { isMyKortixAgentName } from '@kortix/shared';

import { resolveNetworkBoundaryBindings } from '../../secrets/network-boundary';
import { myKortixDeliversHandles } from '../../secrets/strategy';
import { DEFAULT_AGENT_SENTINEL } from '../agents';
import { intersectSecretGrants, listResolvedProjectSecrets } from '../secrets';
import { secretAudienceSubject, type SecretAudienceSubject } from './secret-audience';
import { loadSessionSecretContext, type SessionSecretContext } from './session-secret-context';
import { outsideGrant, sessionGrantWithOwnSecrets } from './session-own-secrets';

/**
 * What a session's sandbox may hold, before delivery: every value its subject
 * reaches, narrowed to the running agent's `secrets` grant and the session
 * allowlist. Shared by the network-boundary bindings and the share guard
 * (secret-audience.ts `sessionPersonOnlyPlaintextSecrets`).
 */
async function loadSessionSecretRows(
  projectId: string,
  sessionId: string,
  subject: SecretAudienceSubject | (() => Promise<SecretAudienceSubject>),
  requestedAgent?: string | null,
  /** `boundary`: the network boundary's bindings; My Kortix has none, and an
   *  unreadable grant fails the read. `share_guard`: what the box holds, My
   *  Kortix's too, and an unreadable grant counts as admitting every secret
   *  (fail closed). */
  purpose: 'boundary' | 'share_guard' = 'boundary',
  /** The session's secret context, when the caller already started the read. */
  context: Promise<SessionSecretContext> = loadSessionSecretContext(projectId, sessionId, requestedAgent),
) {
  const { session, project, grantEnv, personalUserId: personalOwner } = await context;
  if (!session || !project) return null;
  const sessionAgent = session.agentName ?? DEFAULT_AGENT_SENTINEL;
  if (purpose === 'boundary' && isMyKortixAgentName(sessionAgent)) return null;

  // The owner read needs nothing from the grant: it starts beside it.
  const ownerRead = personalOwner();
  let grantUnreadable = false;
  const agentGrantEnv = await grantEnv().catch((error: unknown) => {
    if (purpose !== 'share_guard') throw error;
    grantUnreadable = true;
    return 'all' as const;
  });
  const personalUserId = await ownerRead;
  const rows = await listResolvedProjectSecrets(projectId, personalUserId, subject);
  // AD97: the person's own secrets they named on top of the agent's (session-own-secrets.ts).
  const withOwn = await sessionGrantWithOwnSecrets({ projectId, sessionId, grantEnv: agentGrantEnv, allowlist: session.secretsAllowlist });
  // Fail closed: with no grant to compare against, any allowlisted identifier may be one of theirs.
  const ownAdded = grantUnreadable ? (session.secretsAllowlist ?? []) : outsideGrant(agentGrantEnv, session.secretsAllowlist);
  return { rows, session, agentGrantEnv: withOwn, ownAdded: new Set(ownAdded.map((id) => id.toUpperCase())) };
}

export async function resolveSessionNetworkBoundary(
  projectId: string,
  sessionId: string,
  requestedAgent?: string | null,
  context?: Promise<SessionSecretContext>,
) {
  const loaded = await loadSessionSecretRows(
    projectId,
    sessionId,
    () => secretAudienceSubject({ projectId, sessionId }),
    requestedAgent,
    'boundary',
    context,
  );
  if (!loaded) return [];
  return resolveNetworkBoundaryBindings(loaded.rows, {
    sessionId,
    agentGrantEnv: loaded.agentGrantEnv ?? null,
    sessionAllowlist: loaded.session.secretsAllowlist ?? null,
    // The same decision the env sync makes: My Kortix's `'all'` receives handles.
    unscopedGrantDeliversHandles: myKortixDeliversHandles(
      loaded.session.agentName,
      requestedAgent ?? loaded.session.agentName,
    ),
  });
}

/** The rows the session's grant and allowlist admit, resolved for `subject`. */
export async function listSessionDeliveredSecretRows(
  projectId: string,
  sessionId: string,
  subject: SecretAudienceSubject,
) {
  const loaded = await loadSessionSecretRows(projectId, sessionId, subject, null, 'share_guard');
  if (!loaded) return [];
  // The person's own value of a secret, and their own secret added on top of
  // the agent's grant (AD97), reach the session only through its person.
  const throughPerson = (row: (typeof loaded.rows)[number]) =>
    row.ownValue || loaded.ownAdded.has(row.identifier.toUpperCase()) ? { ...row, audience: 'person' as const } : row;
  const admitted = intersectSecretGrants(loaded.agentGrantEnv, loaded.session.secretsAllowlist ?? null);
  if (admitted === undefined || admitted === 'all') return loaded.rows.map(throughPerson);
  const allowed = new Set(admitted.map((identifier) => identifier.toUpperCase()));
  return loaded.rows.filter((row) => allowed.has(row.identifier.toUpperCase())).map(throughPerson);
}
