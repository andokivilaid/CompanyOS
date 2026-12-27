/**
 * The model, effort and agent a draft's first prompt starts its session with.
 *
 * A draft has no session, so it has no runtime and no `useSession` picks. The
 * lists come from the workspace, as the web's new-session composer reads them
 * before a sandbox exists: the model picker catalog (`useWorkspaceModels`) and
 * the agents in `kortix.yaml` (`useVisibleAgents({ projectId })`). The picks
 * are the host's state, so they survive `Ctrl+N` and are handed to the session
 * the first prompt creates (`startSession`, `initialPicks` on the composer).
 */

import { type ModelKey, useVisibleAgents, useWorkspaceConfig, useWorkspaceModels } from '@kortix/sdk/react';
import { useMemo } from 'react';

import { type ComposerSelection, type ComposerSelectionSession, useComposerSelection } from './use-composer-selection.ts';

export interface DraftPicks {
  model: ModelKey | null;
  agent: string | null;
  variant: string | null;
}

export const NO_DRAFT_PICKS: DraftPicks = { model: null, agent: null, variant: null };

export function useDraftSelection(
  projectId: string,
  picks: DraftPicks,
  setPicks: (update: (current: DraftPicks) => DraftPicks) => void,
): ComposerSelection {
  const models = useWorkspaceModels(projectId);
  const agents = useVisibleAgents({ projectId });
  const config = useWorkspaceConfig(projectId);
  const session = useMemo<ComposerSelectionSession>(
    () => ({
      models,
      agents,
      defaultAgent: config?.default_agent ?? null,
      picks: {
        ...picks,
        setModel: (model) => setPicks((current) => ({ ...current, model })),
        setAgent: (agent) => setPicks((current) => ({ ...current, agent })),
        setVariant: (variant) => setPicks((current) => ({ ...current, variant })),
      },
    }),
    [models, agents, config?.default_agent, picks, setPicks],
  );
  return useComposerSelection(session, projectId);
}
