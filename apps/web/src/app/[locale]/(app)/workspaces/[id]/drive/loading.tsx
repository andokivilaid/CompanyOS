import { DriveSkeleton } from '@kortix/ui/workspace/layout/drive-skeleton';

/**
 * Navigation Suspense boundary for /workspaces/[id]/drive. It paints the
 * Drive page's own frame (folder tree, action row, folder grid) on click, the
 * same shape `FilesView` draws while its drive loads, and gives Next.js a
 * cacheable prefetch target under the dynamic `[id]` layout.
 */
export default function ProjectDriveLoading() {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <DriveSkeleton />
    </div>
  );
}
