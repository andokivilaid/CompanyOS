'use client';

import type { AdminConnector } from '@kortix/sdk';

import { ConnectorAgents as ConnectorAgentRows } from '../../access/agent-connections';
import { useAgentAccess } from '../use-agent-access';

/**
 * Access: per account, who among people may use it and which agents work
 * through it with what runs without asking: the agent rows are the ones an
 * agent's own Connectors view shows (`access/agent-connections.tsx`). Editing
 * an agent needs `project.agent.write` and `project.connector.write`; changing
 * who may use an account needs the right to manage the workspace's
 * connections. A reader still sees who has access.
 */
export function ConnectorAgents({ projectId, connector }: { projectId: string; connector: AdminConnector }) {
  const access = useAgentAccess(projectId);
  return <ConnectorAgentRows projectId={projectId} slug={connector.slug} canEdit={access.canEdit} />;
}
