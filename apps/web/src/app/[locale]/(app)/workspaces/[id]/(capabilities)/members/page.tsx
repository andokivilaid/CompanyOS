'use client';

/**
 * /workspaces/[id]/members — a legacy link (bookmarks, emails, the palette's
 * older rows). Members is a section of the one Settings panel:
 * `/workspaces/<id>/settings/people`. The query (`?member=<id>`) survives.
 */

import { settingsPageHref } from '@kortix/ui/workspace/admin/simple-settings';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useEffect } from 'react';

export default function WorkspaceMembersRedirect() {
  const params = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const router = useRouter();
  const projectId = params?.id ?? '';

  useEffect(() => {
    if (!projectId) return;
    router.replace(settingsPageHref(projectId, 'people', undefined, Object.fromEntries(searchParams ?? [])));
  }, [projectId, router, searchParams]);

  return null;
}
