import { cn } from '../lib/utils';
import * as React from 'react';

function Skeleton({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      {...props}
      className={cn(
        'bg-primary/10 relative animate-pulse overflow-hidden rounded-lg py-4',
        className,
      )}
    />
  );
}

/**
 * One line of text that has not loaded. `className` takes the text's own size
 * classes (`text-sm`, `text-2xl`): a zero-width character gives the row the
 * line height of that text, so the bar sits where the text will sit. The bar
 * is 0.8em tall; `barClassName` sets its width.
 */
function SkeletonText({ className, barClassName }: { className?: string; barClassName?: string }) {
  return (
    <div className={cn('flex min-w-0 items-center', className)}>
      {'​'}
      <Skeleton className={cn('h-[0.8em] rounded-md py-0 motion-reduce:animate-none', barClassName)} />
    </div>
  );
}

export { Skeleton, SkeletonText };
