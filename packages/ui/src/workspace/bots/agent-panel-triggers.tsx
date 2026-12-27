'use client';

import { useProjectConfig } from '@kortix/sdk/react';

import { CapabilityShellEmbedProvider, type CapabilityShellEmbed } from '../../customize/shared/capability-page-shell';
import { TriggersPage } from '../../customize/triggers/triggers-page';
import { useAgentPanel, usePanelView } from './agent-panel-context';
import { PanelToolbar } from './agent-panel-toolbar';

/** The page's own search, ⋯ and New trigger, in the panel's one toolbar row. */
const toolbar: CapabilityShellEmbed['toolbar'] = ({ search, action }) => (
  <PanelToolbar section="triggers" search={search}>
    {action}
  </PanelToolbar>
);

/** The Triggers tab: the Triggers screen itself, for this Agent or for every one. An open trigger shows in the tab. */
export function TriggersPanel() {
  const { projectId, agentName } = useAgentPanel();
  const { scope } = usePanelView('triggers');
  const defaultAgent = useProjectConfig(projectId)?.default_agent;
  return (
    <CapabilityShellEmbedProvider value={{ agentName, toolbar }}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <TriggersPage projectId={projectId} surface={scope === 'agent' ? { kind: 'agent', agentName } : { kind: 'global' }} defaultAgent={defaultAgent} />
      </div>
    </CapabilityShellEmbedProvider>
  );
}
