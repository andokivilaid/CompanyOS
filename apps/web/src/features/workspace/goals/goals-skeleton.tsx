'use client';

import { cn } from '@kortix/ui/lib/utils';
import { Skeleton, SkeletonText } from '@kortix/ui/skeleton';

import { useTranslations } from '@/i18n/use-translations';

/**
 * The loading shapes of the Goals page (`goals-page.tsx`). This file imports
 * only primitives and the translator: the route boundary
 * (`goals/(list)/loading.tsx`) paints it before the page module arrives.
 */

/** The page column: the title, the sticky toolbar and the list share its edges. */
export const GOALS_PAGE = 'mx-auto w-full max-w-5xl px-4 md:px-10';

const TITLE_WIDTHS = ['w-56', 'w-72', 'w-44', 'w-64', 'w-48', 'w-60'];
const STATE_WIDTHS = ['w-40', 'w-32', 'w-48', 'w-36', 'w-44', 'w-28'];

/**
 * The list while it loads: one group heading, then six rows in `GoalRow`'s
 * shape (the status icon, the outcome, the state line, the criteria count).
 */
export function GoalsListSkeleton() {
  return (
    <section aria-hidden className="-mx-3 flex flex-col gap-1">
      <div className="flex h-5 items-center gap-1.5 px-3">
        <SkeletonText className="text-xs" barClassName="w-20" />
        <Skeleton className="h-4 w-5 rounded-md py-0 motion-reduce:animate-none" />
      </div>
      <div className="flex flex-col">
        {TITLE_WIDTHS.map((width, index) => (
          <div key={index} className="flex items-start gap-3 px-3 py-2.5">
            <Skeleton className="mt-0.5 size-4 shrink-0 rounded-full py-0 motion-reduce:animate-none" />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <SkeletonText className="text-sm" barClassName={width} />
              <SkeletonText className="text-xs" barClassName={STATE_WIDTHS[index]} />
            </div>
            <SkeletonText className="hidden shrink-0 self-center text-xs sm:flex" barClassName="w-8" />
          </div>
        ))}
      </div>
    </section>
  );
}

/**
 * The whole page before its module arrives, in `GoalsPage`'s frame: the
 * title, the 48px toolbar row (its tools appear only once goals load), then
 * the list.
 */
export function GoalsPageSkeleton() {
  const t = useTranslations('goals');
  return (
    <div aria-busy className="relative flex h-svh flex-col overflow-hidden">
      <div aria-hidden className="min-h-0 flex-1 overflow-hidden">
        <div className={cn(GOALS_PAGE, 'pt-14 pb-1')}>
          <div className="text-foreground text-2xl font-medium tracking-tight">{t('title')}</div>
        </div>
        <div className="border-b border-transparent">
          <div className={cn(GOALS_PAGE, 'min-h-12 py-2')} />
        </div>
        <div className={cn(GOALS_PAGE, 'flex flex-col gap-8 pt-6 pb-20')}>
          <GoalsListSkeleton />
        </div>
      </div>
    </div>
  );
}
