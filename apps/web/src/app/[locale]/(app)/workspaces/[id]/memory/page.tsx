import { createScopedKortix } from '@kortix/sdk/server';
import { PROJECT_FOLDER_DIR, PROJECT_FOLDER_MEMORY_DIR } from '@kortix/shared';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { getEnv } from '@/lib/env-config';
import { createClient } from '@/lib/supabase/server';
import { desktopShellPath, isDesktopShell } from '@/lib/workspace-redirects';

/** Files maps it to `/Memory` in a workspace with one tree (`oneTreeDrivePath`). */
const wiki = `${PROJECT_FOLDER_DIR}/${PROJECT_FOLDER_MEMORY_DIR}`;

/** Resolve old opaque page IDs through the authorized v1 endpoint, not by guessing a file path. */
async function legacyWikiPath(projectId: string, pageId: string): Promise<string | null> {
  try {
    const supabase = await createClient();
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) return null;
    const kortix = createScopedKortix({ backendUrl: getEnv().BACKEND_URL, getToken: async () => session.access_token });
    const page = await kortix.project(projectId).memory.pages.get(pageId);
    return page.layer_id === 'company' ? page.path : null;
  } catch {
    // Deleted, unreadable, or unavailable: leave the person in the Wiki folder.
    return null;
  }
}

export default async function LegacyMemoryRedirect({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ page?: string | string[] }>;
}) {
  const [{ id }, { page }, requestHeaders] = await Promise.all([params, searchParams, headers()]);
  const path = typeof page === 'string' && /^[A-Za-z0-9_-]{1,2048}$/.test(page) ? await legacyWikiPath(id, page) : null;
  const cut = path?.lastIndexOf('/') ?? 0;
  const folder = (path ? path.slice(0, cut) : wiki).slice(1).split('/').map(encodeURIComponent).join('/');
  const file = path ? `&${new URLSearchParams({ file: path.slice(cut + 1) })}` : '';
  const destination = `/workspaces/${id}/drive?path=${folder}${file}`;
  redirect(isDesktopShell(requestHeaders.get('user-agent')) ? desktopShellPath(destination) : destination);
}
