/**
 * Backpressure for the live tail (GET …/events/stream): write only while the
 * client reads. `desiredSize` is the stream controller's room in bytes; at or
 * below 0 the client's queue is full.
 */

import { authorize } from '../../iam/authorize';
import { actorForToken } from '../../iam/actor';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { validateAccountTokenById, validateAccountTokenByIdForHeldRun } from '../../repositories/account-tokens';
import { readOAuthAccessTokenState } from '../../oauth/access-token';
import { isServiceAccountActive } from '../../repositories/service-accounts';
import { evaluateSessionGate, loadPolicyAndActivity, touchActivity } from '../../iam/session-gate';
import { authorizeProjectAccess, loadProjectRow } from '../lib/project-access';
import type { EventReader } from './visibility';

/** A long-lived tail asks the ordinary workspace gates again before every raw page. */
export async function refreshTailReader(reader: EventReader, browserLive = false): Promise<EventReader | null> {
  let actor = reader.loaded.actor;
  if (!actor) return null;
  try {
    if (reader.oauthTokenId) {
      const token = await readOAuthAccessTokenState(reader.oauthTokenId);
      if (!token || token.revokedAt || token.expiresAt < new Date() || !token.clientActive) return null;
    }
    const browser = reader.browserAuth;
    if (browser && (!browserLive || (browser.expiresAt && Date.now() / 1000 > browser.expiresAt))) return null;
    const credential = actor.credential;
    if (credential.kind === 'service_account' && (
      !reader.serviceAccountHashes || !(await isServiceAccountActive(actor.accountId, credential.serviceAccountId, reader.serviceAccountHashes))
    )) return null;
    if (credential.kind === 'pat' || credential.kind === 'agent_session') {
      // Match the server-owned adapter identity; HTTP credentials keep their lease check.
      const validate = reader.inProcessTokenId === credential.tokenId ? validateAccountTokenByIdForHeldRun : validateAccountTokenById;
      const token = await validate(credential.tokenId);
      if (!token.isValid) return null;
      actor = await actorForToken(actor.userId, actor.accountId, credential.tokenId, {
        ctx: actor.ctx, sessionId: token.sessionId,
        known: { projectId: token.projectId ?? null, agentGrant: token.agentGrant ?? null, serviceAccountId: token.serviceAccountId ?? null, sessionId: token.sessionId, onBehalfOfUserId: token.onBehalfOfUserId, scopes: token.scopes },
      });
    }
    const projectId = reader.loaded.row.projectId;
    const row = await loadProjectRow(projectId);
    if (!row) return null;
    if (browser?.sessionId) {
      // Read afresh: the HTTP middleware memo is valid for one request, not a live tail.
      const policy = await loadPolicyAndActivity(row.accountId, actor.userId, browser.sessionId);
      if (policy && evaluateSessionGate({ nowMs: Date.now(), iatSeconds: browser.issuedAt, ...policy }) !== 'allow') return null;
      if (policy && (policy.maxLifetimeMinutes !== null || policy.idleTimeoutMinutes !== null)) {
        await touchActivity(row.accountId, actor.userId, browser.sessionId, null, null, policy.lastSeenAt);
      }
    }
    const loaded = await authorizeProjectAccess({
      userId: reader.loaded.userId, projectId, row, action: 'read', actor,
      isServiceAccount: credential.kind === 'service_account',
    });
    if (!(await authorize(actor, PROJECT_ACTIONS.PROJECT_TRIGGER_READ, { type: 'project', id: projectId })).allowed) return null;
    return { ...reader, loaded };
  } catch {
    // Fail closed; reconnect re-runs HTTP authentication and resumes only delivered rows.
    return null;
  }
}

/**
 * Wait while the client's queue is full. True when there is room again; false
 * when the client read nothing for `stallMs` (the tail then closes it, and the
 * client resumes from its last `id:` with `after`) or the tail closed.
 */
export async function waitForRoom(input: {
  desiredSize: () => number | null;
  closed: () => boolean;
  stallMs: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<boolean> {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const since = now();
  while (!input.closed() && (input.desiredSize() ?? 1) <= 0) {
    if (now() - since >= input.stallMs) return false;
    await sleep(input.pollMs ?? 250);
  }
  return !input.closed();
}
