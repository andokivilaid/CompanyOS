/**
 * THE TWO WRITERS of `project_sessions.agent_name` after create, and the IAM
 * question that gates them: `repointSessionAgentToDeclaredDefault` (the
 * manifest dropped the session's agent) and `moveAgent` in
 * `projects/lib/session-agent-lock.ts` (a person picked another agent for their
 * running session, `PUT …/sessions/:id/agent`).
 *
 * Nothing else in the API has ever updated that column. Two modules assert it
 * in prose — `projects/lib/secret-grant.ts` ("a column nothing ever updates")
 * and `projects/lib/session-token-grant.ts:395` ("the create-time agent and
 * nothing ever updates it"). Both stay true in spirit: the column is still the
 * agent the session IS, and the only thing that moves it is the manifest
 * dropping the agent it named. `repointSessionAgentToDeclaredDefault` below is
 * that one writer, called from exactly one production site:
 * `config-releases/routes.ts`, on the daemon's own descriptor request
 * (`recordAssignment`), i.e. once per boot/converge. It is idempotent: after
 * the write the manifest declares the column's name and the decision resolves
 * to `declared`, so no later request writes again.
 *
 * The IAM question is asked about the SESSION'S OWNER, not the caller. The
 * caller on that path is the sandbox's own credential, which carries no IAM
 * identity by construction (`Credential.kind === 'sandbox'`). Re-pointing is a
 * permanent change to what the owner's session runs, so it clears the same
 * deny-by-default agent gate `resolveAndAuthorizeAgent` applies to a launch.
 */

import { failureText } from '../shared/error-cause';
import { projectSessions } from '@kortix/db';
import { and, eq, isNull } from 'drizzle-orm';
import { actorForUser } from '../iam/actor';
import { filterAccessibleObjects } from '../iam/authorize';
import { logger } from '../lib/logger';
import { recordAuditEvent } from '../shared/audit';
import { db } from '../shared/db';
import type { GitBackedProject } from '../projects/surface';
import { loadAgentRosterAtCommit } from './agent-roster';
import { resolveSessionReleaseAgent } from './session-agent';
import { viewModeOn } from './view-mode';

export interface RepointSubject {
  projectId: string;
  accountId: string;
  sessionId: string;
  /** `project_sessions.created_by`. Null for a backend/service-origin session. */
  ownerUserId: string | null;
}

/**
 * May this session's owner run `agentName`?
 *
 * The same fold the composer's agent list and `resolveAndAuthorizeAgent` use,
 * so what the picker offers, what a launch accepts and what a re-point may
 * move a session onto cannot drift.
 *
 * A session with no owner user id is not a member-tier principal at all — it
 * was created by a service account or a backend key acting for the account,
 * which the fold passes through unfiltered anyway. Answer `true` rather than
 * inventing a denial from a missing column.
 */
export async function ownerMayUseAgent(subject: RepointSubject, agentName: string): Promise<boolean> {
  if (!subject.ownerUserId) return true;
  const actor = actorForUser(subject.ownerUserId, subject.accountId);
  const accessible = await filterAccessibleObjects(actor, subject.projectId, 'agent', [agentName]);
  return accessible.includes(agentName);
}

/**
 * Move the session onto `to`, once, with an audit row.
 *
 * Returns true when the column now says `to` — including when a concurrent
 * request already wrote it. The `WHERE agent_name = from` predicate is what
 * makes a second writer a no-op instead of a second audit row.
 */
export async function repointSessionAgentToDeclaredDefault(
  subject: RepointSubject,
  from: string,
  to: string,
): Promise<boolean> {
  let updated: { sessionId: string }[];
  try {
    updated = await db
      .update(projectSessions)
      .set({ agentName: to })
      .where(and(eq(projectSessions.sessionId, subject.sessionId), eq(projectSessions.agentName, from)))
      .returning({ sessionId: projectSessions.sessionId });
  } catch (error) {
    logger.warn('[config-releases] agent re-point write failed', {
      session_id: subject.sessionId,
      from,
      to,
      error: failureText(error),
    });
    return false;
  }
  if (updated.length === 0) return false;
  // The new agent may run in another environment: its box takes that environment's network.
  void import('../projects/surface').then(({ applySessionNetworkPolicy }) => applySessionNetworkPolicy(subject.sessionId, 'agent-repoint'));

  await recordAuditEvent({
    accountId: subject.accountId,
    projectId: subject.projectId,
    sessionId: subject.sessionId,
    actorUserId: subject.ownerUserId,
    actorType: 'system',
    action: 'SESSION_AGENT_REPOINTED',
    resourceType: 'project_session',
    resourceId: subject.sessionId,
    outcome: 'success',
    agentName: to,
    before: { agent_name: from },
    after: { agent_name: to },
    metadata: {
      reason: 'the project manifest no longer declares the session agent',
      declared_default_agent: to,
    },
  }).catch((error: Error) =>
    logger.warn('[config-releases] agent re-point audit failed', {
      session_id: subject.sessionId,
      error: failureText(error),
    }),
  );
  return true;
}

/**
 * After `session-agent-switch.ts` moved the session from `from` to `to` (or put
 * it back): the box's network follows the agent, and one audit row says who asked.
 */
export async function noteAgentSwitched(subject: RepointSubject, from: string | null, to: string, actorUserId: string): Promise<void> {
  void import('../projects/surface').then(({ applySessionNetworkPolicy }) => applySessionNetworkPolicy(subject.sessionId, 'agent-switch'));

  await recordAuditEvent({
    accountId: subject.accountId,
    projectId: subject.projectId,
    sessionId: subject.sessionId,
    actorUserId,
    actorType: 'human',
    action: 'SESSION_AGENT_SWITCHED',
    resourceType: 'project_session',
    resourceId: subject.sessionId,
    outcome: 'success',
    agentName: to,
    before: { agent_name: from },
    after: { agent_name: to },
    metadata: { reason: 'the person picked another agent for the session' },
  }).catch((error: Error) =>
    logger.warn('[sessions] agent switch audit failed', { session_id: subject.sessionId, error: error.message }),
  );
}

/**
 * The agent a NEW box for this session runs (a reopen or restart that provisions).
 *
 * The descriptor route re-points a dropped agent on the daemon's first request,
 * but a new box never gets that far: its env build compiles the stored agent
 * first and throws "Agent … is not declared", so the box never starts and the
 * session can never open again. This takes the same decision before the build,
 * with the same IAM check and the same audited writer.
 *
 * Returns the stored name whenever nothing is re-pointed: an undropped agent,
 * view mode (a session keeps its agent, AD32), an owner who may not run the
 * default, or a manifest read that failed. The build then fails or runs as before.
 */
export async function agentForNewBox(
  project: { projectId: string; accountId: string; repoUrl: string; defaultBranch: string; manifestPath: string | null; metadata?: unknown },
  session: { sessionId: string; agentName: string | null; baseRef: string | null; createdBy?: string | null },
  deps = { savedAgent, commitAt: newBoxCommit, loadRoster: loadAgentRosterAtCommit, ownerMayUseAgent, repoint: repointSessionAgentToDeclaredDefault },
): Promise<string | null> {
  let stored = session.agentName;
  const subject: RepointSubject = { projectId: project.projectId, accountId: project.accountId, sessionId: session.sessionId, ownerUserId: session.createdBy ?? null };
  const gitProject = { projectId: project.projectId, repoUrl: project.repoUrl, defaultBranch: project.defaultBranch, manifestPath: project.manifestPath ?? 'kortix.yaml', gitAuthToken: null, metadata: project.metadata };
  try {
    // The caller read `session` before it marked it as starting: a switch may have moved the agent in between, none can now.
    stored = await deps.savedAgent(session.sessionId);
    if (!stored || viewModeOn(project)) return stored;
    const roster = await deps.loadRoster(gitProject, await deps.commitAt(gitProject, session.baseRef ?? project.defaultBranch));
    const decision = resolveSessionReleaseAgent(stored, roster);
    if (decision.kind !== 'repoint' || !(await deps.ownerMayUseAgent(subject, decision.agent))) return stored;
    return (await deps.repoint(subject, decision.dropped, decision.agent)) ? decision.agent : stored;
  } catch (error) {
    logger.warn('[config-releases] could not decide the agent of a new box; it keeps the stored agent', {
      session_id: session.sessionId,
      error: failureText(error),
    });
    return stored;
  }
}

async function savedAgent(sessionId: string): Promise<string | null> {
  const [row] = await db.select({ agentName: projectSessions.agentName }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)).limit(1);
  return row?.agentName ?? null;
}

/** The commit the env build compiles at: the served config volume head, else the base ref's tip. */
async function newBoxCommit(project: GitBackedProject & { metadata?: unknown }, baseRef: string): Promise<string> {
  const { resolveCommitSha, servedConfigVolumeHead } = await import('../projects/surface');
  return (await servedConfigVolumeHead(project)) ?? (await resolveCommitSha(project, baseRef, 'tip-proof'));
}
