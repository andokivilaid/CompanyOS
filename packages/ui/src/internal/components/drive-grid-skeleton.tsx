import { Skeleton, SkeletonText } from '../../primitives/skeleton';

const NAME_WIDTHS = ['w-20', 'w-28', 'w-16', 'w-24', 'w-28', 'w-20'];

/**
 * A Drive folder's grid while it loads, in `DriveGridView`'s shape: a section
 * heading and its count, then six cards (a 120px thumbnail, the name under it)
 * in the same auto-fill columns. `sections`: 2 for a repository root, which
 * lists Folders and then Files.
 */
export function DriveGridSkeleton({ sections = 1 }: { sections?: 1 | 2 }) {
  return (
    <div aria-hidden className="space-y-7 p-5">
      {Array.from({ length: sections }, (_, section) => (
        <section key={section} className="space-y-2">
          <div className="flex w-fit items-center gap-2 px-1">
            <SkeletonText className="text-sm" barClassName="w-14" />
            <SkeletonText className="text-xs" barClassName="w-4" />
          </div>
          <div className="grid gap-x-4 gap-y-5" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(168px, 1fr))' }}>
            {NAME_WIDTHS.map((width, index) => (
              <div key={index} className="flex flex-col gap-2">
                <Skeleton className="h-[120px] rounded-xl py-0 motion-reduce:animate-none" />
                <SkeletonText className="px-0.5 text-sm" barClassName={width} />
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
