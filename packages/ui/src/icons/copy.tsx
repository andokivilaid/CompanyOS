'use client';

import type { IconProps } from '@phosphor-icons/react';
import { forwardRef } from 'react';

import { cn } from '../lib/utils';

/**
 * The copy glyph: two rounded squares. The only copy icon in Kortix UI, never
 * Phosphor `CopyIcon` or `CopySimpleIcon`. `size-4` unless the caller sizes
 * it. The view box leaves Phosphor's margin around the squares, so they stand as
 * large as the icons beside them. Takes Phosphor's props, so it drops into any `Icon` slot; `weight` and
 * `mirrored` do nothing here.
 */
export const Copy = forwardRef<SVGSVGElement, IconProps>(function Copy(
  { size, color = 'currentColor', weight: _weight, mirrored: _mirrored, alt, children, className, ...props },
  ref,
) {
  return (
    <svg
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      width={size ?? 20}
      height={size ?? 20}
      viewBox="-2 -2 28 28"
      fill="none"
      stroke={color}
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn(size === undefined && 'size-4', className)}
      {...props}
    >
      {alt ? <title>{alt}</title> : null}
      {children}
      <path d="M15.8284 4C15.4046 2.8015 14.2714 2 13 2H5C3.34315 2 2 3.34315 2 5V13C2 14.2714 2.8015 15.4046 4 15.8284M11 8H19C20.65684 8 22 9.34316 22 11V19C22 20.65684 20.65684 22 19 22H11C9.34316 22 8 20.65684 8 19V11C8 9.34316 9.34316 8 11 8Z" />
    </svg>
  );
});

