import { cn } from '../../lib/utils';

/** The Review page's top bar: where you are on the left, the item's controls on the right. The sidebar header's height, so their rules are one line. */
export const REVIEW_BAR =
  'border-border bg-background sticky top-0 z-10 flex h-11 shrink-0 items-center gap-1 border-b px-3 sm:px-5';

/**
 * Review's loading placeholders. Each is drawn in the shape of what replaces
 * it (the change page, its outputs), so nothing moves when the data lands.
 * One highlight crosses the whole view (`.kx-skeleton-group` in
 * components.css); with reduced motion the blocks stay solid and still.
 */
function Bone({ className }: { className?: string }) {
  return <div aria-hidden className={cn('kx-skeleton rounded-md', className)} />;
}

/**
 * The outputs while the change's files load: the main output's card, then
 * one row per other file (at most 3), in the "N more" list's own shape.
 * Shown only when the change reports files; text-only changes show nothing.
 */
export function ReviewOutputsSkeleton({ count, grouped = true }: { count: number; grouped?: boolean }) {
  const rows = Math.min(Math.max(count - 1, 0), 3);
  return (
    <div
      data-pane-part="outputs-loading"
      role="status"
      aria-busy="true"
      className={cn('space-y-4', grouped && 'kx-skeleton-group')}
    >
      <div className="overflow-hidden rounded-xl border">
        <Bone className="h-72 rounded-none" />
        <div className="flex items-center gap-2.5 border-t px-3 py-2.5">
          <Bone className="size-4 rounded-sm" />
          <Bone className="h-3.5 w-44" />
          <Bone className="h-3.5 w-8" />
        </div>
      </div>
      {rows > 0 ? (
        <div className="space-y-1.5">
          <Bone className="h-3.5 w-14" />
          <div className="divide-border divide-y overflow-hidden rounded-xl border">
            {Array.from({ length: rows }, (_, i) => (
              <div key={i} className="flex items-center gap-2.5 px-3 py-2.5">
                <Bone className="size-4 rounded-sm" />
                <Bone className={cn('h-3.5', i % 2 ? 'w-36' : 'w-48')} />
                <Bone className={cn('h-3.5', i % 2 ? 'w-40' : 'w-28')} />
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The change page before its item is known: title, the property chips, the
 * agent line, the question, and one output, in the page's own column.
 */
export function ReviewPageSkeleton({ inSidebar = false }: { inSidebar?: boolean }) {
  return (
    <div
      data-testid="review-page-skeleton"
      role="status"
      aria-busy="true"
      className={cn('kx-skeleton-group mx-auto w-full px-4 pt-6 pb-12 sm:px-6', inSidebar ? 'max-w-3xl' : 'max-w-5xl *:max-w-2xl')}
    >
      <div className="space-y-3">
        {/* The title is in the bar when the list is in the sidebar. */}
        {inSidebar ? null : <Bone className="h-6 w-3/5" />}
        <div className="flex items-center gap-3">
          <Bone className="h-6 w-16 rounded-md" />
          <Bone className="h-4 w-20" />
          <Bone className="h-4 w-12" />
        </div>
      </div>
      <div className="mt-8 space-y-4">
        <div className="flex items-center gap-2">
          <Bone className="size-5 rounded-md" />
          <Bone className="h-4 w-14" />
          <Bone className="h-4 w-16" />
        </div>
        <div className="space-y-2">
          <Bone className="h-5 w-1/2" />
          <Bone className="h-4 w-4/5" />
        </div>
        <ReviewOutputsSkeleton count={3} grouped={false} />
      </div>
    </div>
  );
}

/**
 * The Review page before its module arrives, in `WorkspaceInbox`'s frame: the
 * top bar (the crumb "Review / <view>" left, the filter right), then the
 * change page skeleton in its column. The route boundary
 * (`review/loading.tsx`) paints it; this file imports nothing heavy.
 */
export function ReviewRouteSkeleton() {
  return (
    <div aria-busy className="bg-background flex h-svh min-h-0 flex-col overflow-hidden">
      <div aria-hidden className={REVIEW_BAR}>
        <div className="kx-skeleton-group flex min-w-0 flex-1 items-center gap-1.5 px-1.5 sm:px-0">
          <Bone className="h-3.5 w-12" />
          <Bone className="h-3.5 w-20" />
        </div>
        <Bone className="size-7 rounded-lg" />
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        <ReviewPageSkeleton />
      </div>
    </div>
  );
}
