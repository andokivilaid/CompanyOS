'use client';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Skeleton, SkeletonText } from '../../primitives/skeleton';

/**
 * The loading shapes of the Agents page (`BotsHome` in bots-page.tsx). This
 * file imports only primitives and the translator: the route boundary
 * (`bot/(list)/loading.tsx`) paints it before the page module arrives.
 */

/** The page column: the Artifacts page uses the same cap and gutter. */
export const BOTS_HOME_PAGE = 'mx-auto w-full max-w-5xl px-4 md:px-10';
/** The header row: the title at the left, search and New agent at the right. The title's line is taller than its controls, so the row holds still while they load. */
export const BOTS_HOME_HEADER = 'flex items-center gap-3 pt-14 pb-1';
/** The grid of Agent cards: one, two or three across by the column's width (`@container/agents`). */
export const BOTS_HOME_GRID = 'grid grid-cols-1 gap-x-8 gap-y-10 @lg/agents:grid-cols-2 @3xl/agents:grid-cols-3';

const NAME_WIDTHS = ['w-1/3', 'w-1/2', 'w-2/5', 'w-1/4', 'w-1/2', 'w-1/3'];
const FACT_WIDTHS = ['w-3/5', 'w-1/2', 'w-2/3', 'w-2/5', 'w-1/2', 'w-3/5'];

/** Six cards in `BotHomeCard`'s shape: the 16:9 well, the name, the line of facts. */
export function BotsGridSkeleton() {
  return (
    <div aria-hidden className={BOTS_HOME_GRID}>
      {NAME_WIDTHS.map((width, index) => (
        <div key={index} className="flex min-w-0 flex-col gap-3">
          <Skeleton className="aspect-[16/9] w-full rounded-2xl py-0 motion-reduce:animate-none" />
          <div className="flex min-w-0 flex-col gap-0.5 px-1">
            <SkeletonText className="text-sm" barClassName={width} />
            <SkeletonText className="text-xs" barClassName={FACT_WIDTHS[index]} />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * The whole page before its module arrives, in `BotsHome`'s frame: the title,
 * (its search and New agent wait for the list), then the card grid.
 */
export function BotsHomeSkeleton() {
  const t = useTranslations('botPage');
  return (
    <div aria-busy className="relative flex min-h-0 flex-1 flex-col">
      <div aria-hidden className="min-h-0 flex-1 overflow-hidden">
        <div className={cn(BOTS_HOME_PAGE, BOTS_HOME_HEADER)}>
          <div className="text-foreground min-w-0 flex-1 truncate text-2xl font-medium tracking-tight">{t('title')}</div>
        </div>
        <div className={cn(BOTS_HOME_PAGE, '@container/agents pt-6 pb-20')}>
          <BotsGridSkeleton />
        </div>
      </div>
    </div>
  );
}
