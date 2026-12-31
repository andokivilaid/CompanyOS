import type { NextRequest } from 'next/server';
import { forwardPrivateMedia, isUuid, mediaMime, refuseMedia } from '@/lib/private-media';

type Params = { projectId: string; sessionId: string };

/** The volume route checks session visibility and volume freshness for every range. */
export async function GET(request: NextRequest, { params }: { params: Promise<Params> }) {
  const { projectId, sessionId } = await params;
  const path = request.nextUrl.searchParams.get('path') ?? '';
  const mime = mediaMime(path);
  if (!isUuid(projectId) || !isUuid(sessionId) || !mime || !path.startsWith('/workspace/') ||
    path.slice('/workspace/'.length).split('/').some((part) => !part || part === '.' || part === '..') || /[\\\u0000]/.test(path)) {
    return refuseMedia(404);
  }
  const query = new URLSearchParams({ path });
  return forwardPrivateMedia(request, mime, `/workspaces/${projectId}/sessions/${sessionId}/workspace-volume/files/content?${query}`);
}
