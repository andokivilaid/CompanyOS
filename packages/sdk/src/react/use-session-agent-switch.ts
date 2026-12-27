'use client';

import { useCallback, useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { switchWorkspaceSessionAgent, type ProjectSession } from '../core/rest/projects-client/sessions';
import { registerIdentityReset } from './identity-reset-registry';
import { qk } from './query-keys';

export interface SessionAgentSwitch {
  /** Switch the session. A refusal goes to `onRefused` and changes nothing. */
  switchAgent: (agentName: string) => void;
  /**
   * Null when no pick is still switching the session. Else it settles once no
   * pick is, also none made during the wait, and this host read the session row
   * again: true when the session runs the last picked agent, false when that
   * switch was refused. A send awaits it, so a message written right after a
   * pick runs the picked agent (and its default model), or is not sent at all.
   */
  pendingSwitch: () => Promise<boolean> | null;
}

/**
 * The last pick of each session (by durable session id) that is still
 * switching. Outside the hook: a thread that is closed and opened again still
 * waits for the pick made before.
 */
const pending = new Map<string, Promise<boolean>>();
// Sign-out clears the query client: a pick queued behind another then never settles.
registerIdentityReset(() => pending.clear());

/**
 * Switch a durable session's agent through the server's one contract
 * (`PUT …/sessions/:id/agent`, KRTX-5912): the agent pickers of the web and
 * the mobile thread.
 */
export function useSessionAgentSwitch(
  projectId: string | null | undefined,
  projectSessionId: string | null | undefined,
  onRefused: (error: Error) => void,
): SessionAgentSwitch {
  const queryClient = useQueryClient();
  const refused = useRef(onRefused);
  refused.current = onRefused;
  const { mutateAsync } = useMutation({
    scope: { id: `session-agent:${projectId}:${projectSessionId}` },
    // The pick carries its own session: a switch that finishes after the thread navigated applies to the session it was picked in.
    mutationFn: (pick: { projectId: string; projectSessionId: string; agent: string }) =>
      switchWorkspaceSessionAgent(pick.projectId, pick.projectSessionId, pick.agent),
    onSuccess: (result, pick) => {
      queryClient.setQueryData<ProjectSession>(qk.project.session(pick.projectId, pick.projectSessionId), (row) =>
        row ? { ...row, agent_name: result.agent_name } : row,
      );
    },
    // Here, not on the promise: it replaces the host's default error toast.
    onError: (error) => refused.current(error),
    // Also after a failure: another client may have switched the session, or a
    // slow switch finished after its request timed out. The lists name each
    // session's agent too, and mobile reads the row from one.
    onSettled: (_result, _error, pick) => queryClient.invalidateQueries({ queryKey: qk.project.sessionsScope(pick.projectId) }),
  });

  const switchAgent = useCallback(
    (agent: string) => {
      if (!projectId || !projectSessionId) return;
      const settle = async () => {
        const ran = await mutateAsync({ projectId, projectSessionId, agent }).then(
          () => true,
          () => false,
        );
        // The query cache notifies on a timer: let the readers of the row render first.
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (pending.get(projectSessionId) === pick) pending.delete(projectSessionId);
        return ran;
      };
      const pick = settle();
      pending.set(projectSessionId, pick);
    },
    [projectId, projectSessionId, mutateAsync],
  );
  const pendingSwitch = useCallback(
    () => {
      const last = () => (projectSessionId ? pending.get(projectSessionId) : undefined);
      const settled = async (pick: Promise<boolean>): Promise<boolean> => {
        const ran = await pick;
        const next = last();
        return next ? settled(next) : ran;
      };
      const pick = last();
      return pick ? settled(pick) : null;
    },
    [projectSessionId],
  );
  return { switchAgent, pendingSwitch };
}
