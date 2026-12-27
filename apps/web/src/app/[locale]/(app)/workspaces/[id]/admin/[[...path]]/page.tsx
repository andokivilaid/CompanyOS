'use client';

import { useParams, useRouter } from 'next/navigation';
import { useEffect } from 'react';

import { CapabilitiesSkeleton } from '@kortix/ui/customize/shared/capability-skeleton';
import { settingsHrefForAdminPath } from '@kortix/ui/workspace/admin/simple-settings';

import { decodeSegment } from '@/features/workspace/project-admin/project-admin-route';

/**
 * `/workspaces/[id]/admin/**`, the address of Workspace settings until
 * 2026-12-24. Old links (bookmarks, emails, notifications, agent messages)
 * open the same page under `/settings`, with their query and anchor. In the
 * browser, not on the server: only the browser knows the `#anchor`.
 */
export default function LegacyAdminPage() {
  const { id: projectId, path } = useParams<{ id: string; path?: string[] }>();
  const router = useRouter();
  const key = (path ?? []).join('/');
  useEffect(() => {
    const segments = key ? key.split('/').map(decodeSegment) : [];
    router.replace(settingsHrefForAdminPath(projectId, segments, window.location.search, window.location.hash));
  }, [projectId, key, router]);
  return <CapabilitiesSkeleton />;
}
