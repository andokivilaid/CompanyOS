'use client';

import dynamic from 'next/dynamic';
import { useParams } from 'next/navigation';

import { AgentPage } from '@kortix/ui/customize/agents/agent-page';

import { decodeSegment } from '@/features/workspace/project-admin/project-admin-route';

const AppsView = dynamic(() => import('@/features/apps/apps-view').then((m) => m.AppsView), {
  ssr: false,
});

/**
 * /workspaces/[id]/settings/agents/[name] — one agent, in the Workspace settings
 * pane under Agents. Rendered inside `SimpleSettingsLayout` from `settings/layout.tsx`.
 */
export default function ProjectAdminAgentPage() {
  const { id: projectId, name } = useParams<{ id: string; name: string }>();
  const agentName = decodeSegment(name);
  return (
    <AgentPage
      key={agentName}
      projectId={projectId}
      agentName={agentName}
      renderApps={({ agentName: agent, grant, needsAppRead }) => (
        <AppsView projectId={projectId} surface={{ kind: 'agent', agentName: agent }} grant={grant} needsAppRead={needsAppRead} />
      )}
    />
  );
}
