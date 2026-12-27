'use client';

import type { ReactNode } from 'react';

import { CaretRightSolidIcon } from '../../icons/caret-right-solid';
import { cn } from '../../lib/utils';
import { StatusDot, type StatusTone } from '../../primitives/status';

/**
 * The name over a group of sidebar rows: it folds the group. Folded, it stands
 * for the rows it hides: how many, the state that matters most, and the
 * brighter ink when the open row is one of them. Its row is a `group/heading`:
 * an open group shows its caret on hover.
 */
export function FoldButton({
  name,
  label = name,
  icon,
  folded,
  count,
  holdsOpen,
  tone,
  onFold,
}: {
  name: string;
  /** The accessible name, when it says more than `name`. */
  label?: string;
  icon?: ReactNode;
  folded: boolean;
  /** The rows in the group. */
  count: number;
  /** The open row is in this group. */
  holdsOpen: boolean;
  /** The state of the hidden rows. */
  tone?: StatusTone;
  onFold: (folded: boolean) => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={!folded}
      aria-label={label}
      onClick={() => onFold(!folded)}
      className={cn(
        'hover:text-foreground focus-visible:ring-sidebar-ring flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-lg px-2 text-xs outline-hidden select-none focus-visible:ring-2',
        folded && holdsOpen ? 'text-foreground' : 'text-muted-foreground',
      )}
    >
      {icon}
      <span className="truncate">{name}</span>
      <CaretRightSolidIcon
        aria-hidden
        className={cn(
          'size-3.5 shrink-0',
          !folded && 'rotate-90 md:opacity-0 md:group-hover/heading:opacity-100 md:group-has-[:focus-visible]/heading:opacity-100',
        )}
      />
      {folded && count > 0 ? <span className="tabular-nums">{count}</span> : null}
      {folded && tone ? <StatusDot tone={tone} className="ml-1 size-2" /> : null}
    </button>
  );
}
