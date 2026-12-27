'use client';

import { useFeatureFlag, useProjectConfig } from '@kortix/sdk/react';

import { CreateAgentModal } from './create-agent-modal';
import { QuickAgentDialog } from './quick-agent-dialog';

interface NewAgentDialogProps {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * New agent, from the sidebar and from Customize → Agents. With
 * `kortix_v2_ux` on it is the one-field dialog (`QuickAgentDialog`): the Agent
 * exists at once and its chat opens. With the flag off it is
 * `CreateAgentModal`: My Kortix writes the agent through a change request.
 * Nothing renders until the flag answers, so the wrong dialog never shows.
 */
export function NewAgentDialog({ projectId, open, onOpenChange }: NewAgentDialogProps) {
  const flag = useFeatureFlag(projectId, 'kortix_v2_ux');
  if (flag.isLoading) return null;
  if (!flag.enabled) return <ChangeRequestAgentModal projectId={projectId} open={open} onOpenChange={onOpenChange} />;
  return <QuickAgentDialog projectId={projectId} open={open} onOpenChange={onOpenChange} />;
}

/** The flag-off dialog. Its own component: the config loads only for this path. */
function ChangeRequestAgentModal({ projectId, open, onOpenChange }: NewAgentDialogProps) {
  const config = useProjectConfig(projectId);
  return <CreateAgentModal open={open} onOpenChange={onOpenChange} projectId={projectId} config={config ?? null} />;
}
