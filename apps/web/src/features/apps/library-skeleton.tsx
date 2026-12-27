'use client';

import { cn } from '@kortix/ui/lib/utils';
import { Skeleton, SkeletonText } from '@kortix/ui/skeleton';

import { useTranslations } from '@/i18n/use-translations';

/**
 * The loading shapes of the Apps and Artifacts pages (`library-view.tsx`).
 * This file imports only primitives and the translator: the route boundaries
 * (`apps/(list)/loading.tsx`, `artifacts/(list)/loading.tsx`) paint it before
 * the page module arrives.
 */

/** The page column: the title, the sticky toolbar and the content share its edges. */
export const LIBRARY_PAGE = 'mx-auto w-full max-w-5xl px-4 md:px-10';
/** The grid's container query name (`APP_GRID_CONTAINER` in app-density.tsx). */
const GRID_CONTAINER = '@container/apps';
/** The default three-column ladder (`APP_GRID_COLUMN_OPTIONS[3].grid` in app-density.tsx). */
const DEFAULT_GRID = 'grid-cols-1 @lg/apps:grid-cols-2 @3xl/apps:grid-cols-3';

const NAME_WIDTHS = ['w-1/2', 'w-2/3', 'w-2/5', 'w-3/5', 'w-1/3', 'w-1/2'];
const META_WIDTHS = ['w-1/3', 'w-1/4', 'w-2/5', 'w-1/4', 'w-1/3', 'w-2/5'];
const ROW_WIDTHS = ['w-48', 'w-64', 'w-36', 'w-56', 'w-40', 'w-52'];

/**
 * The library's body while it loads: six cards in the grid (a 16:9 well, the
 * name, the meta line), or six rows of the list. `grid` takes the reader's
 * column ladder; the default is three across.
 */
export function LibraryBodySkeleton({
  layout = 'grid',
  grid = DEFAULT_GRID,
}: {
  layout?: 'grid' | 'list';
  grid?: string;
}) {
  if (layout === 'list') {
    return (
      <div aria-hidden className="-mx-2 flex flex-col">
        {ROW_WIDTHS.map((width, index) => (
          // `LIBRARY_ROW`: the kind glyph, the name, the last change, the actions.
          <div key={index} className="flex h-14 items-center gap-3 px-2">
            <span className="flex size-8 shrink-0 items-center justify-center">
              <Skeleton className="size-6 rounded-md py-0 motion-reduce:animate-none" />
            </span>
            <SkeletonText className="flex-1 text-sm" barClassName={width} />
            <SkeletonText className="hidden w-24 shrink-0 justify-end text-xs sm:flex" barClassName="w-20" />
            <span aria-hidden className="size-8 shrink-0" />
          </div>
        ))}
      </div>
    );
  }
  return (
    <div aria-hidden className={cn('grid gap-x-8 gap-y-10', grid)}>
      {NAME_WIDTHS.map((width, index) => (
        // `CARD`: the well, then the name and the meta line under it.
        <div key={index} className="flex flex-col gap-3">
          <Skeleton className="aspect-[16/9] w-full rounded-2xl py-0 motion-reduce:animate-none" />
          <div className="flex flex-col gap-1 px-1">
            <SkeletonText className="text-sm" barClassName={width} />
            <SkeletonText className="text-xs" barClassName={META_WIDTHS[index]} />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * The whole page before its module arrives, in `LibraryView`'s frame: the
 * title (Artifacts: above the toolbar; Apps: at the start of the toolbar
 * row), the 48px toolbar with the scope tabs left and search and Create
 * right, then the card grid.
 */
export function LibraryPageSkeleton({ section }: { section: 'apps' | 'artifacts' }) {
  const t = useTranslations('artifacts');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const titleInBar = section === 'apps';
  const title = titleInBar ? tI18nComplete.raw('text89dd748442c1') : t('title');
  const heading = <div className="text-foreground min-w-0 truncate text-2xl font-medium tracking-tight">{title}</div>;
  return (
    <div aria-busy className="relative flex h-svh flex-col overflow-hidden">
      <div aria-hidden className="min-h-0 flex-1 overflow-hidden">
        {titleInBar ? <div className="pt-12" /> : <div className={cn(LIBRARY_PAGE, 'pt-14 pb-1')}>{heading}</div>}
        <div className="border-b border-transparent">
          <div className={cn(LIBRARY_PAGE, 'flex min-h-12 items-center gap-x-3 py-2')}>
            {titleInBar ? heading : <Skeleton className="h-8 w-48 rounded-lg py-0 motion-reduce:animate-none" />}
            <div className="ms-auto flex items-center gap-1">
              <Skeleton className="size-8 rounded-lg py-0 motion-reduce:animate-none" />
              <Skeleton className="ms-1 h-8 w-20 rounded-lg py-0 motion-reduce:animate-none" />
            </div>
          </div>
        </div>
        <div className={cn(LIBRARY_PAGE, 'flex flex-col gap-10 pt-6 pb-20', GRID_CONTAINER)}>
          <LibraryBodySkeleton />
        </div>
      </div>
    </div>
  );
}
