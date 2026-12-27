import { CapabilitiesSkeleton } from '@kortix/ui/customize/shared/capability-skeleton';

/**
 * Navigation Suspense boundary for /workspaces/[id]/{customize,members,channels}.
 * Each of these routes only redirects into Workspace settings (`/admin/<section>`).
 *
 * `CapabilitiesSkeleton` reads the section from the URL. These paths name no
 * section, so it paints the frame every section shares: the page column, the
 * header bars and a neutral list body.
 *
 * It also gives Next.js a cacheable prefetch target: `workspaces/[id]/layout.tsx`
 * awaits cookies(), so every route below it is dynamic, and Next prefetches a
 * dynamic route only as far as its nearest loading boundary.
 */
export default function CapabilitiesLoading() {
  return <CapabilitiesSkeleton />;
}
