'use client';

import { useParams } from 'next/navigation';

import { ArtifactsView } from '@/features/apps/apps-view';

/** /workspaces/[id]/artifacts: the Artifacts page, with its folders (the layout gates the `artifacts` flag). */
export default function ProjectArtifactsPage() {
  const { id } = useParams<{ id: string }>();
  return <ArtifactsView projectId={id} />;
}
