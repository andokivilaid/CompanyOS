import { ReviewRouteSkeleton } from '@kortix/ui/workspace/review/review-skeleton';

/**
 * Navigation Suspense boundary for /workspaces/[id]/review. It paints the
 * page's own frame (the top bar, then the change page skeleton the page draws
 * while its list loads) on click, and gives Next.js a cacheable prefetch
 * target under the dynamic `[id]` layout.
 */
export default function ProjectReviewLoading() {
  return <ReviewRouteSkeleton />;
}
