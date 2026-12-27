import { LibraryPageSkeleton } from '@/features/apps/library-skeleton';

/**
 * Navigation Suspense boundary for /workspaces/[id]/apps. It paints the
 * page's own frame (the title in the toolbar row, the card grid) on click, and
 * gives Next.js a cacheable prefetch target under the dynamic `[id]` layout.
 * It sits in the `(list)` group, so `/apps/new` never paints the grid.
 */
export default function ProjectAppsLoading() {
  return <LibraryPageSkeleton section="apps" />;
}
