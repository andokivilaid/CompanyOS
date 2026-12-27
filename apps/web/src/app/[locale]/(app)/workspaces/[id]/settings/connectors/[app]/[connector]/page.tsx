'use client';

import { useParams } from 'next/navigation';

import { ConnectorPage } from '@kortix/ui/customize/connectors/detail/connector-page';

import { decodeSegment } from '@/features/workspace/project-admin/project-admin-route';

/** /workspaces/[id]/settings/connectors/<app>/<connector> — one connector, in the Connectors pane. */
export default function ProjectAdminConnectorPage() {
  const { id: projectId, app, connector } = useParams<{ id: string; app: string; connector: string }>();
  const connectorSlug = decodeSegment(connector);
  return (
    <ConnectorPage
      key={connectorSlug}
      projectId={projectId}
      appSegment={decodeSegment(app)}
      connectorSlug={connectorSlug}
    />
  );
}
