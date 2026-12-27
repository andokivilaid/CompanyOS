/**
 * A person's answer, approval, confirmation or note that a session's agent
 * hears as a new message starts a turn of that agent, and can wake or
 * provision its box with the agent's secrets and repository access. So the
 * caller must be one who may run the agent that delivery runs
 * (`deliveredAgent`): the gate `POST /prompts` applies (Strix CWE-863 on
 * #13923). Routes run it before they claim the ask, so a refusal leaves the
 * ask open for someone who may answer it.
 *
 * A refusal (deny, reject, dismiss) is a safety action, not a run of the
 * agent's work, and stays open to everyone who may decide the ask. From a
 * caller who may not run the agent it is recorded and never queued as a
 * message, so it wakes and provisions no box (`mayRunSessionAgent`).
 */
import { projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { db } from '../../shared/db';
import { deliveredAgent } from '../session-lifecycle/delivery-agent-grant';
import { resolveAndAuthorizeAgent } from './http-agent-access';

/** Throws the agent gate's `403` when the caller may not run the agent `sessionId`'s next message runs. */
export async function assertMayRunSessionAgent(
  c: Context,
  loaded: { row: any; userId: string },
  projectId: string,
  sessionId: string,
): Promise<void> {
  const [session] = await db
    .select({ agentName: projectSessions.agentName, spaceId: projectSessions.spaceId })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  // A missing session fails its delivery with its own reason, before any box.
  if (!session) return;
  const agent = await deliveredAgent(sessionId, undefined);
  await resolveAndAuthorizeAgent(c, loaded, projectId, agent, session.agentName, undefined, session.spaceId, sessionId);
}

/** `assertMayRunSessionAgent` as yes or no, for a route that records the input either way. */
export async function mayRunSessionAgent(
  c: Context,
  loaded: { row: any; userId: string },
  projectId: string,
  sessionId: string,
): Promise<boolean> {
  try {
    await assertMayRunSessionAgent(c, loaded, projectId, sessionId);
    return true;
  } catch (error) {
    if (error instanceof HTTPException && error.status === 403) return false;
    throw error;
  }
}
