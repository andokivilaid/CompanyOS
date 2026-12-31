import type { NextRequest } from 'next/server';
import { forwardPrivateMedia, isUuid, mediaMime, refuseMedia } from '@/lib/private-media';

/** The drive API checks the caller's own folder access, and the path, for every range. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ driveId: string }> }) {
  const { driveId } = await params;
  if (!isUuid(driveId)) return refuseMedia(404);
  const path = request.nextUrl.searchParams.get('path') ?? '';
  const mime = mediaMime(path);
  // 415: the viewer reads a type without a known player whole.
  if (!mime) return refuseMedia(415);
  const query = new URLSearchParams({ path });
  return forwardPrivateMedia(request, mime, `/drives/${driveId}/files/content?${query}`);
}
