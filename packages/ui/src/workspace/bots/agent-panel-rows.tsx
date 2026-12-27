import type { ReactNode } from 'react';

import { cn } from '../../lib/utils';
import { Skeleton } from '../../primitives/skeleton';

const ROW = 'flex h-13 w-full items-center gap-3 rounded-lg px-3 text-left';
const WIDTHS = ['w-2/5', 'w-3/5', 'w-1/3'];

/** The scroller under a section's toolbar. */
export const PANEL_LIST = 'min-h-0 flex-1 overflow-y-auto px-1.5 pb-6';

/** One thing in a section's list: its name over one quiet line. With `onOpen` the whole row is the button. */
export function PanelRow({ leading, title, meta, trailing, onOpen }: { leading?: ReactNode; title: string; meta?: ReactNode; trailing?: ReactNode; onOpen?: () => void }) {
  const body = (
    <>
      {leading}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-foreground truncate text-sm leading-5">{title}</span>
        {meta ? <span className="text-muted-foreground truncate text-xs leading-4">{meta}</span> : null}
      </span>
      {trailing}
    </>
  );
  return (
    <li>
      {onOpen ? (
        <button type="button" onClick={onOpen} className={cn(ROW, 'hover:bg-hover focus-visible:ring-ring duration-fast transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset')}>
          {body}
        </button>
      ) : (
        <div className={ROW}>{body}</div>
      )}
    </li>
  );
}

/** The list before it loads, in its rows' own shape. `leading`: the rows start with a 24px logo. */
export function PanelRowsSkeleton({ label, leading = false, rows = 6 }: { label: string; leading?: boolean; rows?: number }) {
  return (
    <ul aria-busy aria-label={label} className={PANEL_LIST}>
      {Array.from({ length: rows }, (_, index) => (
        <li key={index} aria-hidden className={ROW}>
          {leading ? <Skeleton className="size-6 shrink-0 rounded-md py-0" /> : null}
          <span className="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton className={cn('h-3 rounded-full py-0', WIDTHS[index % WIDTHS.length])} />
            <Skeleton className="h-2.5 w-3/4 rounded-full py-0" />
          </span>
        </li>
      ))}
    </ul>
  );
}
