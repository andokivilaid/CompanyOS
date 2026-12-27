'use client';

/**
 * The loading state of every list in the agent's settings: the loaded list's own card and rows,
 * with bars where the words go. One component, so a pane never swaps one layout for another.
 *
 * `SkeletonText` keeps the line height of the text it stands in for, and each control bar is as
 * tall as the control, so a row paints in place.
 */

import type { ReactNode } from 'react';

import { cn } from '../../internal/lib/utils';
import { SETTINGS_ROW_GROUP_CLASS } from '../../primitives/settings-row';
import { Skeleton, SkeletonText } from '../../primitives/skeleton';

/** `Skeleton` pads itself by 32px; a bar with a height of its own must not. */
export function SkeletonBar({ className }: { className?: string }) {
  return <Skeleton className={cn('shrink-0 py-0 motion-reduce:animate-none', className)} />;
}

/** A switch, a button (`w-*` is its width) or an icon button that has not loaded. */
export const SkeletonSwitch = () => <SkeletonBar className="h-[20px] w-[34px] rounded-full" />;
export const SkeletonButton = ({ className = 'w-16' }: { className?: string }) => <SkeletonBar className={cn('h-[29px]', className)} />;

const NAMES = ['w-28', 'w-40', 'w-24', 'w-36', 'w-32', 'w-20'];
const LINES = ['w-44', 'w-56', 'w-36', 'w-52', 'w-40', 'w-48'];

export function SettingsListSkeleton({
  rows = 3,
  leading,
  line = false,
  dense = false,
  control,
  className,
}: {
  rows?: number;
  /** The mark a loaded row starts with. */
  leading?: ReactNode;
  /** A loaded row has a second line. */
  line?: boolean;
  /** The row of `AccessList` (Skills, Extensions, Tools, Apps), else the row of `SettingRow`. */
  dense?: boolean;
  /** What a loaded row ends with. */
  control?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn(SETTINGS_ROW_GROUP_CLASS, className)} aria-hidden data-slot="settings-list-skeleton">
      {Array.from({ length: rows }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: fixed-length placeholder
        <div key={i} className={cn('flex items-center gap-3 px-4', dense ? 'min-h-12 py-2.5' : 'py-3')}>
          {leading}
          <div className="min-w-0 flex-1">
            <SkeletonText className={cn('text-sm', dense && 'leading-5')} barClassName={NAMES[i % NAMES.length]} />
            {line ? <SkeletonText className={cn('text-xs', dense ? 'mt-1' : 'leading-normal')} barClassName={LINES[i % LINES.length]} /> : null}
          </div>
          {control}
        </div>
      ))}
    </div>
  );
}
