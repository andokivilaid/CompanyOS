import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { actorOf } from '../../iam/actor';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { assertActorMayRunAgent, resolveAndAuthorizeAgentAs, type ResolvedAgentAccess } from './agent-access';
import { assertProjectCapability } from './http-project-access';
import { switchSessionAgentInPlace } from './session-agent-switch';

/**
 * The request's fresh on-behalf-of user. The auth middleware reads it on every
 * request; undefined (not null) when it set nothing.
 */
function requestOnBehalfOf(c: Context): string | null | undefined {
  return c.get('onBehalfOfUserId') as string | null | undefined;
}

/**
 * Resolve the agent for a session/prompt and authorize it for this request,
 * or throw the 403 the user can act on. See `resolveAndAuthorizeAgentAs`.
 */
export async function resolveAndAuthorizeAgent(
  c: Context,
  loaded: { row: any; userId: string },
  projectId: string,
  requestedAgent?: unknown,
  sessionAgent?: unknown,
  action = 'project.session.start',
  /** The session's channel. See `resolveAndAuthorizeAgentAs`. */
  spaceId?: string | null,
  /** The existing session the request acts on (a Bot chat). See `resolveAndAuthorizeAgentAs`. */
  sessionId?: string | null,
): Promise<ResolvedAgentAccess> {
  const actor = await actorOf(c, loaded.row.accountId);
  return resolveAndAuthorizeAgentAs(actor, requestOnBehalfOf(c), loaded, projectId, requestedAgent, sessionAgent, action, spaceId, sessionId);
}

/**
 * Switch an existing session's agent for this request: the one contract of
 * `PUT …/sessions/:id/agent` and of a prompt that names another agent
 * (`session-agent-switch.ts`). The caller needs the session-stop capability
 * (a switch restarts the runtime) and may run the agent.
 */
export async function switchSessionAgentForRequest(
  c: Context,
  loaded: Parameters<typeof switchSessionAgentInPlace>[0]['loaded'],
  visible: Parameters<typeof switchSessionAgentInPlace>[0]['visible'],
  projectId: string,
  sessionId: string,
  to: string,
  promptKey?: string,
): ReturnType<typeof switchSessionAgentInPlace> {
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_SESSION_STOP);
  return switchSessionAgentInPlace({
    loaded,
    visible,
    projectId,
    sessionId,
    to,
    promptKey,
    assertCallerMayRun: (agent) =>
      resolveAndAuthorizeAgent(c, loaded, projectId, agent, null, PROJECT_ACTIONS.PROJECT_SESSION_START, visible.row.spaceId, sessionId),
  });
}

/**
 * May the caller run agent `agentName`? Throws `403 agent_not_accessible`
 * naming `action` when not. See `assertActorMayRunAgent`.
 */
export async function assertMayRunAgent(
  c: Context,
  accountId: string,
  projectId: string,
  agentName: string,
  action: string,
): Promise<void> {
  const actor = await actorOf(c, accountId);
  await assertActorMayRunAgent(actor, requestOnBehalfOf(c), projectId, agentName, action);
}


