import { useId } from 'react';

import { cn } from '../lib/utils';

/** A 4×4 ordered dither: each dot of the cell stays on down to its own depth, so the field thins out evenly. */
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5] as const;
const DOT = 2;
const CELL = DOT * 4;
/** How far down the last dots go, in % of the box. */
const REACH = 85;

/**
 * A still dither that is dense at the top of its box and gone before the bottom.
 * Decoration only. The box needs `relative isolate overflow-hidden`: the field
 * sits over the box's fill and under its content. `text-*` sets the ink.
 */
export function DitherFade({ className }: { className?: string }) {
  const id = useId();
  return (
    <svg aria-hidden data-testid="dither-fade" shapeRendering="crispEdges" className={cn('text-foreground/10 pointer-events-none absolute inset-0 -z-10 size-full [mask-image:linear-gradient(black_30%,transparent_85%)]', className)}>
      <defs>
        {BAYER.map((_, cell) => (
          <pattern key={cell} id={`${id}-${cell}`} width={CELL} height={CELL} patternUnits="userSpaceOnUse">
            <rect x={(cell % 4) * DOT} y={Math.floor(cell / 4) * DOT} width={DOT} height={DOT} fill="currentColor" />
          </pattern>
        ))}
      </defs>
      {BAYER.map((threshold, cell) => (
        <rect key={cell} width="100%" height={`${REACH * ((16 - threshold) / 16) ** 1.5}%`} fill={`url(#${id}-${cell})`} />
      ))}
    </svg>
  );
}
