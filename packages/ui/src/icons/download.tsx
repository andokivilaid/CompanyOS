'use client';

import type { IconProps } from '@phosphor-icons/react';
import { forwardRef } from 'react';

/**
 * The download glyph: an arrow into a tray. Use it for every download, never
 * Phosphor `DownloadIcon` or `DownloadSimpleIcon`. Takes Phosphor's props, so
 * it drops into any `Icon` slot; `weight` and `mirrored` do nothing here.
 */
export const DownloadIcon = forwardRef<SVGSVGElement, IconProps>(function DownloadIcon(
  { size = '1em', color = 'currentColor', weight: _weight, mirrored: _mirrored, alt, children, ...props },
  ref,
) {
  return (
    <svg
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      {alt ? <title>{alt}</title> : null}
      {children}
      <path d="M12 3V14M8 10L12 14L16 10M4 18V19C4 20.1046 4.89543 21 6 21H18C19.1046 21 20 20.1046 20 19V18" />
    </svg>
  );
});
