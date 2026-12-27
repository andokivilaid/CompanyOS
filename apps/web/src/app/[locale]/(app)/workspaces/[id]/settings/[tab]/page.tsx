'use client';

import { useParams, useRouter } from 'next/navigation';
import { useEffect } from 'react';

import { resolveSettingsTarget } from '@kortix/ui/workspace/admin/simple-settings';
import { useLegacySectionRedirect } from '@/features/workspace/settings/use-account-section-redirect';

export default function ProjectSettingsTabPage() {
  const params = useParams<{ id: string; tab: string }>();
  const projectId = params?.id ?? '';
  const section = resolveSettingsTarget(params?.tab);
  const router = useRouter();
  const legacy = useLegacySectionRedirect(projectId, section ? null : params?.tab);

  useEffect(() => {
    // The layout owns live sections. Preserve the query on old bookmarks.
    if (!projectId || section || legacy.pending) return;
    router.replace(legacy.href ? withQuery(legacy.href, window.location.search.slice(1)) : `/workspaces/${projectId}/settings`);
  }, [projectId, section, legacy.href, legacy.pending, router]);

  return null;
}

/** `href` with `query` appended; a query already on `href` keeps its own keys. */
function withQuery(href: string, query: string): string {
  if (!query) return href;
  return `${href}${href.includes('?') ? '&' : '?'}${query}`;
}
