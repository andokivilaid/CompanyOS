'use client';

import { useSyncExternalStore } from 'react';

import { PROJECT_PAGE_HEADER_CLASS } from '../../internal/layout/project-page-header';
import { SidebarToggle } from '../../internal/layout/sidebar-toggle';
import { useSettingsPageTitle } from '../../primitives/settings-section-header';
import { Skeleton, SkeletonText } from '../../primitives/skeleton';

import { DriveGridSkeleton } from '../../internal/components/drive-grid-skeleton';

const BAR = 'py-0 motion-reduce:animate-none';

const subscribeNoop = () => () => {};
/** The stored view (`files-store.ts`); the server and the hydrating render draw the default grid. */
const readListView = () => {
  try {
    return window.localStorage.getItem('files-view-mode') === 'list';
  } catch {
    return false;
  }
};

/**
 * The repository browser while it loads, in `FileExplorerPage`'s frame: the
 * page header (`ProjectPageHeader`), then the Folders and Files grid, or the
 * rows of the list view when that is the stored view.
 *
 * Shared by `workspaces/[id]/files/loading.tsx` (the navigation Suspense
 * boundary), `ProjectFilesView`'s pre-ref state and Settings → Code
 * (`CapabilitiesSkeleton`, `ProjectAdminDashboard`), so they can never
 * disagree about layout and the paint does not shift as one hands over to the
 * other.
 *
 * Deliberately imports nothing from `@/features/project-files` (9,291 LOC) or
 * `@/features/file-viewer` (1,877 LOC): this renders inside the loading
 * boundary, so anything imported here lands in the very payload that is
 * supposed to arrive first. `files-route-contract.test.ts` enforces it by
 * inspecting import specifiers, so naming those modules here is safe.
 */
export function ProjectFilesSkeleton({
  settings = false,
}: {
  /** Drawn in Workspace settings: the settings title bar owns the sidebar toggle. */
  settings?: boolean;
}) {
  const settingsTitle = useSettingsPageTitle();
  const listView = useSyncExternalStore(subscribeNoop, readListView, () => false);
  return (
    <div aria-busy className="bg-background flex h-full min-h-0 flex-1 flex-col" data-slot="project-files-skeleton">
      <div className={PROJECT_PAGE_HEADER_CLASS}>
        {settings || settingsTitle !== null ? null : <SidebarToggle />}
        <div className="kx-titlebar-tabs flex h-full min-w-0 flex-1 items-center">
          {settingsTitle ? (
            <h1 className="text-foreground truncate text-sm font-medium">{settingsTitle}</h1>
          ) : (
            <SkeletonText className="text-sm" barClassName="w-12" />
          )}
        </div>
        {/* The version selector, history, Proposed changes and the view menu. */}
        <div aria-hidden className="flex shrink-0 items-center gap-1">
          <Skeleton className={`h-8 w-30 rounded-lg ${BAR}`} />
          <Skeleton className={`size-8 rounded-lg ${BAR}`} />
          <Skeleton className={`h-8 w-8 rounded-lg sm:w-36 ${BAR}`} />
          <Skeleton className={`size-8 rounded-lg ${BAR}`} />
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">
        {listView ? (
          <div aria-hidden className="space-y-1 p-4">
            {Array.from({ length: 10 }, (_, index) => (
              <Skeleton key={index} className="h-10 w-full rounded-md motion-reduce:animate-none" />
            ))}
          </div>
        ) : (
          <DriveGridSkeleton sections={2} />
        )}
      </div>
    </div>
  );
}
