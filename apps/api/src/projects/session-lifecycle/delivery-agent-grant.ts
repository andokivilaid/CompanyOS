/**
 * A person's queued prompt re-asks, when it is delivered, whether its sender
 * may still run the agent it will run (Strix CWE-863 on #13923).
 *
 * `POST /prompts` checks the agent when it queues the row. A row can wait
 * behind a running turn, or come back through "send now" or a dead-letter
 * retry, long after a manager withdrew the sender's grant. Delivery then wakes
 * or provisions a box for that agent, with its secrets and repository access.
 * So the drain asks again, from fresh reads, before admission, placement or a
 * box: the same gate as `/start`, about the agent the delivery will actually
 * run (its own `overrides.agent`, else the session's).
 *
 * Only a person's own input is checked: a row of the prompt route that a
 * human caller sent (`bindTurnIdentity`, `inboxPromptPersonId`), or a
 * person's answer, decision or note queued as a follow-up
 * (`checkSenderAgent`: its route checked the agent when the request came, and
 * a colleague's newer prompt can change the agent the delivery inherits). A
 * trigger, a channel relay, an agent session's message (the route applied the
 * delegation rule) or a platform notice is authorized where it is produced. A
 * row queued before this check shipped carries neither marker and is not asked.
 */
import { projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { actorForUser } from '../../iam/actor';
import { db } from '../../shared/db';
import { resolveAndAuthorizeAgentAs } from '../lib/agent-access';
import { loadProjectRow } from '../lib/project-access';
import { inboxPromptPersonId } from '../lib/prompt-author';
import { PromptDeliveryRefused } from './prompt-delivery-refusal';
import type { PromptOverridesWire } from './prompt-payload';
import { continuationOverrides } from './queued-continue-delivery';
import type { SessionLifecycleCommandRow } from './store';

/**
 * The agent a queued prompt's delivery runs: its own `overrides.agent`; null
 * or undefined means the session's own agent (`continuationOverrides` inherits
 * no agent). "Send now" and the drain both ask the gate about this agent.
 */
export async function deliveredAgent(sessionId: string, own: PromptOverridesWire | undefined): Promise<string | null | undefined> {
  return (await continuationOverrides(sessionId, own))?.agent;
}

/**
 * Throws `PromptDeliveryRefused(403)` when the row's sender may no longer run
 * the agent `agentFor` names (null: the session's agent). `agentFor` is read
 * only for a person's row. A read that fails throws its own error, so the
 * drain retries the row instead of delivering it unchecked.
 *
 * Returns the agent the gate approved (null: the gate named none), or
 * undefined when the row is not a person's and nothing was asked.
 */
export async function assertSenderMayRunAgent(
  row: Pick<SessionLifecycleCommandRow, 'actorUserId' | 'payload' | 'projectId' | 'sessionId'>,
  agentFor: () => Promise<string | null | undefined>,
): Promise<string | null | undefined> {
  const marks = (row.payload ?? null) as { bindTurnIdentity?: unknown; checkSenderAgent?: unknown } | null;
  const person = marks?.bindTurnIdentity === true
    ? inboxPromptPersonId({ actorUserId: row.actorUserId ?? null, payload: row.payload })
    : marks?.checkSenderAgent === true
      ? (row.actorUserId ?? null)
      : null;
  if (!person || !row.sessionId) return undefined;
  const [requestedAgent, project, [session]] = await Promise.all([
    agentFor(),
    loadProjectRow(row.projectId),
    db
      .select({ agentName: projectSessions.agentName, spaceId: projectSessions.spaceId })
      .from(projectSessions)
      .where(eq(projectSessions.sessionId, row.sessionId))
      .limit(1),
  ]);
  // An archived workspace or a deleted session fails its delivery further on,
  // in `continueSession`, with its own reason and before any box.
  if (!project || !session) return undefined;
  try {
    const access = await resolveAndAuthorizeAgentAs(
      actorForUser(person, project.accountId),
      undefined,
      { row: project, userId: person },
      row.projectId,
      requestedAgent ?? null,
      session.agentName,
      'project.session.start',
      session.spaceId,
      row.sessionId,
    );
    return access.agentName ?? null;
  } catch (error) {
    if (!(error instanceof HTTPException) || error.status !== 403) throw error;
    const body = (await error.getResponse().json().catch(() => ({}))) as { code?: unknown };
    throw new PromptDeliveryRefused(403, typeof body.code === 'string' ? body.code : 'agent_not_accessible', error.message);
  }
}

/**
 * The overrides a claimed row is delivered with. A person's row is checked
 * (`assertSenderMayRunAgent`) against the agent its delivery runs (its own, else
 * the session's), and gets that approved agent pinned: delivery resolves its
 * overrides again, and a colleague can switch the session's agent between the
 * two reads. With the agent pinned, the one the gate approved is the one that
 * runs (Strix CWE-863 on #13923). The model and variant still follow the
 * session's newest pick. Any other row keeps its own.
 */
export async function pinnedSenderOverrides(
  row: Pick<SessionLifecycleCommandRow, 'actorUserId' | 'payload' | 'projectId' | 'sessionId'>,
  own: PromptOverridesWire | undefined,
): Promise<PromptOverridesWire | undefined> {
  let resolved: PromptOverridesWire | undefined;
  const approved = await assertSenderMayRunAgent(row, async () => {
    resolved = await continuationOverrides(row.sessionId!, own);
    return resolved?.agent;
  });
  if (approved === undefined) return own;
  return approved ? { ...(resolved ?? {}), agent: approved } : resolved;
}
