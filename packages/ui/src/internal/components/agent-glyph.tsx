import type { CSSProperties } from 'react';

import { pixelMark } from '../lib/pixel-mark';

/** Mark size → tile size. The mark is a multiple of 7, so each pixel lands on
 *  whole device pixels; any other size blurs the edges. Literal px because
 *  this repo's spacing scale is 0.23rem (`size-14` is 51.5px, not 56px). */
export const AGENT_MARK_TILE = { 14: 20, 21: 28, 28: 40, 42: 56, 56: 80 } as const;
export type AgentMarkSize = keyof typeof AGENT_MARK_TILE;

/**
 * The tile colours as CSS variables. `light-dark()` follows the
 * `color-scheme` each theme sets in tokens.css, so one pair covers both themes.
 * Set on the element that paints the tile; `AgentMarkGlyph` reads `--mark-ink`.
 */
export function agentMarkVars(slug: string): CSSProperties {
  const { tone } = pixelMark(slug);
  // The Kortix tile (My Kortix, the starter `kortix` agent) follows the Kortix
  // tile rule: the page surface, never an inverted black tile (decisions.md
  // #8421). No hairline around it.
  if (tone.name === 'brand') {
    // No tile: the Kortix and My Kortix marks sit on the surface, with no box or edge.
    return { '--mark-tile': 'transparent', '--mark-ink': 'var(--foreground)' } as CSSProperties;
  }
  return {
    '--mark-tile': `light-dark(${tone.tile}, ${tone.tileDark})`,
    '--mark-ink': `light-dark(${tone.ink}, ${tone.inkDark})`,
  } as CSSProperties;
}

/**
 * The tile's boundary. None on any tile: the Kortix and My Kortix tiles drew
 * a hairline ring, and the mark reads on its own without one.
 */
export function agentMarkTileClass(_slug: string): string | undefined {
  return undefined;
}

/** The first row that holds a pixel and how many rows down to the last one. Paths are `Mx yhNv1h-Nz` runs. */
function inkedRows(path: string, dither: string | null | undefined, height: number): [number, number] {
  const ys = [...`${path}${dither ?? ''}`.matchAll(/M\d+ (\d+)/g)].map((match) => Number(match[1]));
  if (ys.length === 0) return [0, height];
  const top = Math.min(...ys);
  return [top, Math.max(...ys) + 1 - top];
}

/** The bare pixel figure, painted with `--mark-ink` from an ancestor. A 7 × 7
 *  mark fills `size`; a wider reserved grid (My Kortix's 12 × 10 symbol) keeps
 *  whole-pixel cells, `floor(size / 12)` px each. */
export function AgentMarkGlyph({ slug, size, trim = false }: { slug: string; size: AgentMarkSize; trim?: boolean }) {
  const mark = pixelMark(slug);
  const cell = mark.width === 7 ? size / 7 : Math.max(1, Math.floor(size / 12));
  // `trim`: only the rows that hold pixels, so a mark with an empty bottom row
  // centres on what is drawn, not on its reserved grid.
  const [top, rows] = trim ? inkedRows(mark.path, mark.ditherPath, mark.height) : [0, mark.height];
  return (
    <svg
      aria-hidden
      width={mark.width * cell}
      height={rows * cell}
      viewBox={`0 ${top} ${mark.width} ${rows}`}
      // Inline, so a host's `[&_svg]:size-4` default (menu rows) cannot rescale
      // the pixel grid off whole device pixels.
      style={{ width: mark.width * cell, height: rows * cell }}
      shapeRendering="crispEdges"
      className="shrink-0"
    >
      <path d={mark.path} className="fill-(--mark-ink)" />
      {mark.ditherPath ? (
        <path d={mark.ditherPath} className="fill-(--mark-ink)" opacity={0.5} />
      ) : null}
    </svg>
  );
}
