'use client';

import {
  useRuntimeLocal,
  type RuntimeLocal,
  type UseRuntimeLocalOptions,
} from './use-runtime-local';
import {
  useModelDefaults,
  type UseModelDefaults,
} from './use-model-defaults';
import { useCallback, useMemo } from 'react';
import { platformConfig } from '../core/http/config';
import { useKortixRouteWorkspaceId } from './route-project';
import { useWorkspaceSession } from './use-project-session';
import { useSessionAgentSwitch, type SessionAgentSwitch } from './use-session-agent-switch';

export interface SessionModelSelection extends RuntimeLocal {
  agent: RuntimeLocal['agent'] & Pick<SessionAgentSwitch, 'pendingSwitch'>;
  model: RuntimeLocal['model'] & {
    defaults: UseModelDefaults;
  };
}

/** An agent name, or null for none (`default` is the workspace default, not a name). */
function namedAgent(name: string | null | undefined): string | null {
  const trimmed = name?.trim();
  return trimmed && trimmed !== 'default' ? trimmed : null;
}

/**
 * Project-aware model and agent selection.
 *
 * The SDK owns the server default and free-tier resolution. Hosts supply only
 * the runtime capabilities and optional explicit overrides.
 *
 * A model pick is local: it shows at once, makes no request and leaves a running
 * turn alone. The next prompt carries it (`model.sendKey`). To change the model a
 * session has saved, call `setWorkspaceSessionModel`. `onModelChanged` runs on
 * each pick a person makes.
 *
 * An agent pick in a durable session (`projectSessionId`) switches that session's
 * agent through the server's one contract (`PUT …/sessions/:id/agent`,
 * KRTX-5912), and `agent.current` is the agent the session row saves: what every
 * client and a reload show, and what the next prompt runs. A refused switch
 * toasts the server's reason and changes nothing.
 */
export function useSessionModelSelection(
  options: UseRuntimeLocalOptions & { onModelChanged?: (pickedAtMs: number) => void },
): SessionModelSelection {
  const projectId = useKortixRouteWorkspaceId();
  const defaults = useModelDefaults(projectId);
  const { onModelChanged, projectSessionId } = options;
  // The agent a durable session runs: the one its row saves, else (no name,
  // or `default`) the workspace default. Until the row loads, the host's name
  // for it. Never a local pick: the model defaults below resolve for this agent.
  const sessionRow = useWorkspaceSession(projectId ?? undefined, projectSessionId, { enabled: !!projectSessionId }).data;
  const runsAgent = sessionRow
    ? namedAgent(sessionRow.agent_name) ?? namedAgent(options.defaultAgentName)
    : projectSessionId ? namedAgent(options.boundAgentName) : null;
  const base = useRuntimeLocal({
    ...options,
    savedAgentName: runsAgent,
    freeTier: options.freeTier ?? defaults.freeTier,
    resolveServerDefault:
      options.resolveServerDefault ?? defaults.resolveDefaultFor,
  });

  const baseModelSet = base.model.set;
  const setModel = useCallback<RuntimeLocal['model']['set']>(
    (model, pickOptions) => {
      baseModelSet(model, pickOptions);
      if (model && pickOptions?.recent && !pickOptions.autoSeed) onModelChanged?.(Date.now());
    },
    [baseModelSet, onModelChanged],
  );

  const { switchAgent, pendingSwitch } = useSessionAgentSwitch(projectId, projectSessionId, (error) =>
    platformConfig().onToast?.('error', error.message),
  );
  const baseAgentSet = base.agent.set;
  const setAgent = useCallback<RuntimeLocal['agent']['set']>(
    (name) => {
      if (name && projectId && projectSessionId) switchAgent(name);
      else baseAgentSet(name);
    },
    [projectId, projectSessionId, baseAgentSet, switchAgent],
  );

  return useMemo(
    () => ({
      ...base,
      agent: {
        ...base.agent,
        set: setAgent,
        pendingSwitch,
      },
      model: {
        ...base.model,
        set: setModel,
        defaults,
      },
    }),
    [base, setAgent, pendingSwitch, setModel, defaults],
  );
}
