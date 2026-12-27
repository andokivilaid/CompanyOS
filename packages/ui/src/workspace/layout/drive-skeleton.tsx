import { Skeleton, SkeletonText } from '../../primitives/skeleton';

import { DriveGridSkeleton } from '../../internal/components/drive-grid-skeleton';

const BAR = 'py-0 motion-reduce:animate-none';
/** The folder tree's rows: My files, All files, then its folders one step in. */
const TREE_ROWS = [
  { depth: 0, width: 'w-20' },
  { depth: 0, width: 'w-16' },
  { depth: 1, width: 'w-24' },
  { depth: 1, width: 'w-20' },
  { depth: 1, width: 'w-28' },
  { depth: 1, width: 'w-16' },
];

/**
 * The Drive page while it loads, in `FilesView`'s frame
 * (apps/web/src/features/drives/files-view.tsx): the folder tree column
 * (from `md`), the 44px action row (the place left; New, the view menu and
 * search right), then the folder grid. The route boundary
 * (`drive/loading.tsx`) and the page's own loading state draw it, so the
 * hand-over does not move. It imports only primitives.
 */
export function DriveSkeleton() {
  return (
    <div aria-busy className="bg-background flex h-full min-h-0 flex-1" data-slot="drive-skeleton">
      <div aria-hidden className="kx-drive-tree-column border-border hidden w-64 shrink-0 flex-col border-r md:flex">
        <div className="flex flex-col gap-3 p-2">
          {[TREE_ROWS.slice(0, 1), TREE_ROWS.slice(1)].map((group, groupIndex) => (
            <div key={groupIndex} className="flex flex-col gap-px">
              {group.map((row, index) => (
                <div
                  key={index}
                  className="flex h-7 items-center gap-1.5 pe-2"
                  style={{ paddingInlineStart: `calc(var(--spacing) * ${1 + 4 * row.depth})` }}
                >
                  <span className="flex w-5 shrink-0 justify-center">
                    {row.depth === 0 ? <Skeleton className={`size-4 rounded-md ${BAR}`} /> : null}
                  </span>
                  {row.depth > 0 ? <Skeleton className={`size-4 shrink-0 rounded-md ${BAR}`} /> : null}
                  <SkeletonText className="text-sm" barClassName={row.width} />
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
      <div aria-hidden className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* `DRIVE_ACTION_ROW_CLASS` in drive-toolbar.tsx, with the title-band hook files-view.tsx adds. */}
        <div className="kx-titlebar-row border-border flex h-11 shrink-0 items-center gap-1 border-b px-2 sm:px-4">
          <div className="flex min-w-0 items-center gap-2">
            <Skeleton className={`size-4 rounded-md ${BAR}`} />
            <SkeletonText className="text-sm" barClassName="w-16" />
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-px">
            <Skeleton className={`h-8 w-16 rounded-lg ${BAR}`} />
            <Skeleton className={`size-8 rounded-lg ${BAR}`} />
            <Skeleton className={`size-8 rounded-lg ${BAR}`} />
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">
          <DriveGridSkeleton />
        </div>
      </div>
    </div>
  );
}
