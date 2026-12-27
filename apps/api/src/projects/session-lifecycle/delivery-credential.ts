/**
 * The credential binding a server-side prompt delivery forwards under.
 *
 * Delivery acts as the row's person (`actor_user_id`) with no session binding,
 * so the trigger-session manager override stays available (see the note in
 * `postPrompt`). That person is not always who admission judged. An agent
 * session that prompts a session it spawned is admitted on its OWN standing
 * (`agentSessionStanding`: it owns its children), and the person in its token
 * can be someone who may not open that child: a shared parent session that a
 * colleague prompted acts as the colleague from that turn on. Delivery judged
 * the bare colleague, the proxy answered 403 "Not authorized to access this
 * session", and the message the agent had been told was accepted (202) was
 * dead-lettered.
 *
 * The rule: delivery judges the person first, exactly as before. Only when the
 * person is refused AND the prompt's author session spawned the target, the
 * delivery forwards under the author's binding — the standing admission already
 * accepted, and no more than the author's own token reaches through the proxy.
 * Every other row (no author, an author that is not the target's spawner)
 * keeps `null`.
 */
import { agentSessionStanding } from '../../connectors/share';
import { canAccessSandboxSession, takeSessionAccessRefusal } from '../../shared/preview-ownership';
import { sessionSharedThroughSpace } from '../lib/session-group-viewer';

export interface DeliveryCredentialInput {
  /** `payload.authorSessionId`: the agent session that sent the prompt. */
  authorSessionId: string | null | undefined;
  /** The session the prompt is for. */
  sessionId: string;
  projectId: string;
  accountId: string;
  /** The row's person, as the delivery forwards it. */
  userId: string;
  /** The target session's metadata (`spawned_by_session`). */
  metadata: unknown;
}

/** Pure: does the author session own the target by agent standing? */
export function authorOwnsTarget(input: Pick<DeliveryCredentialInput, 'authorSessionId' | 'sessionId' | 'metadata'>): boolean {
  if (!input.authorSessionId || input.authorSessionId === input.sessionId) return false;
  return agentSessionStanding(input.authorSessionId, {
    sessionId: input.sessionId,
    metadata: input.metadata,
    visibility: 'private',
  }, false).isOwner;
}

export async function deliveryCredentialBinding(
  input: DeliveryCredentialInput,
  personMayReach: (input: DeliveryCredentialInput) => Promise<boolean> = personReachesTarget,
): Promise<string | null> {
  if (!authorOwnsTarget(input)) return null;
  if (await personMayReach(input)) return null;
  return input.authorSessionId!;
}

/** The proxy's own verdict for the delivery with no binding (cached 10 s, shared with the forward). */
async function personReachesTarget(input: DeliveryCredentialInput): Promise<boolean> {
  const access = {
    sessionId: input.sessionId,
    userId: input.userId,
    // `postPrompt` forwards the target as the caller session.
    callerSessionId: input.sessionId,
    boundCredentialSessionId: null,
  };
  const allowed = await canAccessSandboxSession({
    ...access,
    projectId: input.projectId,
    accountId: input.accountId,
    sharedThroughSpace: () => sessionSharedThroughSpace(input.projectId, input.userId, input.sessionId),
  });
  // No request was refused: drop the recorded reason instead of leaving it for the next refusal's log.
  if (!allowed) takeSessionAccessRefusal(access);
  return allowed;
}
