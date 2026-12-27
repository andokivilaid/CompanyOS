import { LibraryPageSkeleton } from '@/features/apps/library-skeleton';

/**
 * Navigation Suspense boundary for /workspaces/[id]/artifacts. It paints the
 * page's own frame (title, toolbar, card grid) on click, and gives Next.js a
 * cacheable prefetch target under the dynamic `[id]` layout. It sits in the
 * `(list)` group, so an artifact's own URL never paints the grid.
 */
export default function ProjectArtifactsLoading() {
  return <LibraryPageSkeleton section="artifacts" />;
}
