/**
 * The writer of a config change made by a request: its Actor and what the
 * request says about it, handed to the config writers as a plain value
 * (`ConfigWriterRef`, projects/lib/config-save.ts). Resolved only when the
 * change goes to the config volume, so a git write builds nothing here.
 */
import type { Context } from 'hono';
import type { ConfigWriterRef } from '../projects/surface';
import { actorOf } from './actor';
import { getAgentGrant, isProjectSessionPrincipal } from './agent-scope';
import { callerKortixSessionId } from './caller-session';
import { claimRequestAnswer } from './request-deadline';

/**
 * The writer of `c`, asked about `accountId` (the workspace's account). The
 * grant and the session decide whether an agent's change is held for a
 * person (Config Volume Plan P4.4, `projects/held-changes.ts`); a hold
 * commits only when the request claims its answer first (the deadline).
 */
export function requestConfigWriter(c: Context, accountId: string): ConfigWriterRef {
  return async () => ({
    actor: await actorOf(c, accountId),
    authType: (c.get('authType') as string | undefined) ?? '',
    sessionPrincipal: isProjectSessionPrincipal(c),
    agentGrant: getAgentGrant(c),
    sessionId: callerKortixSessionId(c),
    // Unset stays undefined, as the agent checks of the trigger routes read it (`requestOnBehalfOf`).
    onBehalfOfUserId: c.get('onBehalfOfUserId') as string | null | undefined,
    claimAnswer: () => claimRequestAnswer(c),
  });
}
