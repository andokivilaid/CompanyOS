import type { ReactNode } from 'react';

import { cn } from '../lib/utils';

/**
 * The number in front of one step of a setup list, commands to run in order.
 * As tall as a `text-sm` line, so it lines up with the step's title.
 */
export function StepNumber({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'bg-muted text-foreground flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-medium tabular-nums',
        className,
      )}
    >
      {children}
    </span>
  );
}
