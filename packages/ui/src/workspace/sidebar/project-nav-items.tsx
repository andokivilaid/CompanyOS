'use client';

import { ProjectAppsNavItem, ProjectArtifactsNavItem } from './footer/project-apps-nav';
import { ProjectBotsNavItem } from './footer/project-bots-nav';
import { ProjectGoalsNavItem } from './footer/project-goals-nav';
import { ProjectFilesNavItem } from './footer/project-files-nav';
import { ProjectReviewNavItem } from './footer/project-review-nav';
import { PinnableRow, type PinnablePage } from './rail-pins';
import { useCapabilityAccess } from '../../internal/layout/project-settings-nav';
import { memo } from 'react';
import { SIDEBAR_NAV_ITEM_IDS, type SidebarNavItemId } from '../../internal/stores/sidebar-nav-store';

/**
 * The nav rows under New session, in one fixed order. Each row applies its
 * own flag and permission gate and renders nothing when the project does not
 * offer it. Spaces are the channel sidebar under the `chat` flag
 * (project-spaces-nav.tsx).
 *
 * `review` is first: it is the one row that counts what waits on you (change
 * requests, agent questions, approvals), as Review is first in the Spaces
 * list and a top row of the mobile drawer.
 *
 * `apps` is the Apps row and `artifacts` the Artifacts row.
 *
 * `bots` (`kortix_v2_ux`) is last: a section, the Bots row and one row per Bot
 * (`ProjectBotsNavItem`), right above the session list. Last, so its rows
 * never push the fixed rows down. The icon rail (`sidebar_rail`) draws its own
 * Bots button, so its More menu leaves it out.
 */
/** The nav rows and Bots (`ProjectBotNavItems`). */
type NavRowId = SidebarNavItemId | 'bots';
/** Every row, always: no row hides behind a menu, so none can be out of reach. */
const NAV_ROWS: readonly SidebarNavItemId[] = SIDEBAR_NAV_ITEM_IDS;

/** `review={false}`: the host shows the Review row elsewhere (`chat` on: first in `ProjectSpacesNav`). */
export const ProjectNavItems = memo(function ProjectNavItems({
  projectId,
  review = true,
  bots = true,
  customize = true,
  pin,
  omit = [],
  counts = true,
}: {
  projectId: string;
  review?: boolean;
  /** False: the host shows the Bots row elsewhere (`chat` on: first in `ProjectSpacesNav`; the icon rail: its own button). */
  bots?: boolean;
  /** False: Customize has its own control (the icon rail's, `sidebar_rail`). */
  customize?: boolean;
  /** The rail's More menu: each row gets a pin button that shows the page on the rail. */
  pin?: { pins: readonly PinnablePage[]; toggle: (id: PinnablePage) => void };
  /** Rows the host shows elsewhere (the icon rail's own buttons). */
  omit?: readonly NavRowId[];
  /** False (the rail's More menu): no count badges. */
  counts?: boolean;
}) {
  // Review is what needs the person, so it leads.
  const rows = pin ? [...NAV_ROWS, 'bots' as const] : reviewFirst([...NAV_ROWS, 'bots']);
  return (
    <>
      {rows.filter((id) => !omit.includes(id) && (review || id !== 'review') && (customize || id !== 'customize') && (bots && !pin ? true : id !== 'bots')).map((id) =>
        pin && id !== 'customize' && id !== 'bots' && id !== 'artifacts' ? (
          <PinnableRow key={id} pinned={pin.pins.includes(id)} onToggle={() => pin.toggle(id)}>
            <NavItem id={id} projectId={projectId} counts={counts} />
          </PinnableRow>
        ) : (
          <NavItem key={id} id={id} projectId={projectId} counts={counts} />
        ),
      )}
    </>
  );
});

/**
 * Review, for the people who decide: the caller may read Review and act on
 * it (approve a change request, answer an agent). The Customize access rule's
 * `review` tab, the rule the mobile drawer's Review row applies too.
 */
function ReviewNavEntry({ projectId, counts }: { projectId: string; counts: boolean }) {
  const access = useCapabilityAccess(projectId);
  if (!access.settled || !access.tabs.includes('review')) return null;
  return <ProjectReviewNavItem projectId={projectId} bare={!counts} />;
}

function NavItem({ id, projectId, counts }: { id: NavRowId; projectId: string; counts: boolean }) {
  switch (id) {
    case 'bots':
      return <ProjectBotsNavItem projectId={projectId} />;
    case 'review':
      return <ReviewNavEntry projectId={projectId} counts={counts} />;
    case 'customize':
      return null;
    case 'apps':
      return (
        <>
          <ProjectAppsNavItem projectId={projectId} />
        </>
      );
    case 'artifacts':
      // Its own row, so moving Apps into More never hides it.
      return <ProjectArtifactsNavItem projectId={projectId} />;
    case 'files':
      // Only Review shows a count in the sidebar.
      return <ProjectFilesNavItem projectId={projectId} showCount={false} />;
    case 'goals':
      return <ProjectGoalsNavItem projectId={projectId} />;
  }
}

/**
 * The nav rows with `kortix_v2_ux` on: every row, Review first. The Bots
 * block is not here: the host draws it after these rows, before Pinned and Sessions.
 */
export const ProjectBotNavItems = memo(function ProjectBotNavItems({ projectId }: { projectId: string }) {
  const rows = reviewFirst(NAV_ROWS);
  return (
    <>
      {rows.map((id) => (
        <NavItem key={id} id={id} projectId={projectId} counts />
      ))}
    </>
  );
});

/** One nav row with its count, for a host that places rows itself (the Spaces sidebar). */
export function ProjectNavItem({ id, projectId }: { id: NavRowId; projectId: string }) {
  return <NavItem id={id} projectId={projectId} counts />;
}

/** The shown rows with Review moved first; a hidden Review stays hidden. */
export function reviewFirst(rows: readonly NavRowId[]): NavRowId[] {
  return rows.includes('review') ? ['review', ...rows.filter((id) => id !== 'review')] : [...rows];
}
