'use client';

import type { IconProps } from '@phosphor-icons/react';
import { forwardRef } from 'react';

import { cn } from '../lib/utils';

/**
 * The connect glyph: four outlined circles, two of them joined by a line. The
 * Connect row of Settings. `size-4` unless the caller sizes it. Takes
 * Phosphor's props, so it drops into any `Icon` slot; `weight` and `mirrored`
 * do nothing here.
 */
export const ConnectIcon = forwardRef<SVGSVGElement, IconProps>(function ConnectIcon(
  { size, color = 'currentColor', weight: _weight, mirrored: _mirrored, alt, children, className, ...props },
  ref,
) {
  return (
    <svg
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      width={size ?? 20}
      height={size ?? 20}
      viewBox="0 0 24 24"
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
      <path d="M10 17.5C10 19.433 8.433 21 6.5 21C4.567 21 3 19.433 3 17.5C3 15.567 4.567 14 6.5 14C8.433 14 10 15.567 10 17.5ZM21 6.5C21 8.433 19.433 10 17.5 10C15.567 10 14 8.433 14 6.5C14 4.567 15.567 3 17.5 3C19.433 3 21 4.567 21 6.5ZM9 5.5C9 7.433 7.433 9 5.5 9C3.567 9 2 7.433 2 5.5C2 3.567 3.567 2 5.5 2C7.433 2 9 3.567 9 5.5ZM22 18.5C22 20.433 20.433 22 18.5 22C16.567 22 15 20.433 15 18.5C15 16.567 16.567 15 18.5 15C20.433 15 22 16.567 22 18.5ZM8.9749 15.0251L15.0251 8.9749" fill="none" />
    </svg>
  );
});
