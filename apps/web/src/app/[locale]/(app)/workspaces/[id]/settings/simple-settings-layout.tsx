'use client';

import { useBots, useFeatureFlag } from '@kortix/sdk/react';
import { useRouter, useSearchParams, useSelectedLayoutSegments } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';

import { parseDatasetSegments } from '@kortix/ui/customize/evals/eval-meta';
import { CapabilitiesSkeleton } from '@kortix/ui/customize/shared/capability-skeleton';
import {
  isPersonalSettingsSection,
  isSimpleOnlySection,
  parseSettingsSection,
  resolveSettingsTarget,
} from '@kortix/ui/workspace/admin/simple-settings';
import { v2AdminRedirectHref, v2AgentPageMoves } from '@kortix/ui/workspace/admin/workspace-settings-rail';
import {
  decodeSegment,
  ProjectAdminRoute,
} from '@/features/workspace/project-admin/project-admin-route';

/**
 * The one settings page, mounted once in
 * `settings/layout.tsx`: the Workspace settings dashboard with a Personal
 * group, on the section the path names (`/settings` alone opens General).
 * Section switches keep it mounted.
 *
 * A page below a section (`/settings/agents/<name>`, `/settings/connectors/<app>`,
 * an eval job, task or dataset) renders in that section's pane (`content`).
 *
 * A segment that names no section is the `[tab]` page's to
 * resolve (a legacy redirect, else `/settings`).
 *
 * With `kortix_v2_ux` on as well, the agent-level sections (Agents, Skills,
 * Triggers, Events, Connectors) live on each Agent's pages: their addresses
 * move there before the dashboard mounts. Only a bare section root moves: a
 * connector's page or any query (an OAuth return, `?id=`, `?all=1`) stays here
 * in the section's unlisted pane. One agent (`/settings/agents/<name>`) moves
 * only when it is a Bot the caller may configure: a subagent has no Bot page.
 * The address waits for the roster.
 */
export function SimpleSettingsLayout({ projectId, children }: { projectId: string; children: ReactNode }) {
  const segments = useSelectedLayoutSegments();
  const router = useRouter();
  const searchParams = useSearchParams();
  const v2 = useFeatureFlag(projectId, 'kortix_v2_ux');
  const raw = segments[0] ? decodeSegment(segments[0]) : undefined;
  const section = parseSettingsSection(raw);
  const detail = segments[1] ? decodeSegment(segments[1]) : undefined;
  // One agent's page moves only to a Bot the caller may configure; the roster says which.
  const agentDetail = raw === 'agents' && !!detail;
  const bots = useBots(v2.enabled && agentDetail ? projectId : null, { archived: true });
  // A roster that cannot load keeps the editor here: never a move to a page that may not exist.
  const isBot = bots.isError ? false : v2AgentPageMoves(agentDetail ? detail : undefined, bots.data);
  const rosterPending = agentDetail && isBot === undefined;
  const rawV2Href =
    section && !isSimpleOnlySection(section) && !isPersonalSettingsSection(section)
      ? v2AdminRedirectHref(projectId, section, detail, new URLSearchParams(searchParams?.toString()), isBot)
      : null;
  // Decided once per address: a page that opened with a query it then clears
  // (Connectors' `?custom=1`, an OAuth `?c=`) stays, and never moves later.
  const addressKey = `${section ?? ''}/${detail ?? ''}`;
  const [kept, setKept] = useState<string | null>(null);
  if (section && !rawV2Href && !rosterPending && kept !== addressKey) setKept(addressKey);
  const v2Href = section && kept === addressKey ? null : rawV2Href;
  useEffect(() => {
    if (v2.isLoading || !v2.enabled || !v2Href || rosterPending) return;
    router.replace(v2Href);
  }, [v2.isLoading, v2.enabled, v2Href, rosterPending, router]);

  // A page key (`people`) or a section (`groups`) is the settings page's; anything else is the `[tab]` page's.
  if (raw && !resolveSettingsTarget(raw)) return <>{children}</>;
  // Wait for the flag on an address that may move: the dashboard never flashes.
  if (v2Href && (v2.isLoading || v2.enabled)) return <CapabilitiesSkeleton />;

  // A page below the section. A dataset address that names no dataset shows the list.
  const isDeep = segments.length > 1 && (raw !== 'eval-datasets' || isDatasetPath(segments.slice(1)));
  return (
    <>
      <ProjectAdminRoute
        projectId={projectId}
        section={raw}
        agentPage={agentDetail}
        content={isDeep ? children : undefined}
        simple
      />
      {isDeep ? null : <div hidden>{children}</div>}
    </>
  );
}

/** Whether the segments below `/settings/eval-datasets` name a dataset. A catch-all's segments come joined by slashes; a malformed escape names none. */
function isDatasetPath(segments: readonly string[]): boolean {
  try {
    return parseDatasetSegments(segments.flatMap((segment) => segment.split('/')), null) !== null;
  } catch {
    return false;
  }
}
