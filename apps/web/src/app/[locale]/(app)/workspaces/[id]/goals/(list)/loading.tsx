import { GoalsPageSkeleton } from '@/features/workspace/goals/goals-skeleton';

/**
 * Navigation Suspense boundary for /workspaces/[id]/goals. It paints the
 * page's own frame (title, toolbar row, goal rows) on click, and gives
 * Next.js a cacheable prefetch target under the dynamic `[id]` layout. It
 * sits in the `(list)` group, so a goal's own URL never paints the list.
 */
export default function ProjectGoalsLoading() {
  return <GoalsPageSkeleton />;
}
