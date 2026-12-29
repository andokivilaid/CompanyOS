'use client';

/**
 * THE attachment tile — one component for the composer preview, the sent
 * message, the boot stand-in and the queued row, so a file can never look one
 * way while it is being attached and another the moment it is sent.
 *
 * The shape (2026-09-06, from Jay's reference): a square. A named file shows
 * its name top-left over two lines and its extension as a badge bottom-left.
 * An image IS the picture, edge to edge, with the same badge over its corner.
 * No icon: the extension badge says what the file is, and the name says which
 * one. There is no rows-vs-tiles mode and no second rectangle shape — the
 * earlier 120px "file rectangle" beside 80px "image squares" gave every
 * message a ragged right edge.
 *
 * Every value is a token (`kortix-brand`): `size-24` on the 0.23rem
 * scale (~88px), `rounded-lg`, the one `border-border` hairline, `bg-popover`
 * as the lifted-surface fill, `text-xs` for the name. The badge is the design
 * system's `Badge` at `size="xs"`, uppercase — the note at the badge says why.
 */

import { Fragment, type ReactNode } from 'react';

import { imagePathProps } from '../../lib/image-path';
import { Badge } from '../../primitives/badge';
import { Close } from '../../icons/close';
import { cn } from '../../lib/utils';
import { formatFileSize } from '@kortix/shared/constants';
import {
  attachmentExtension,
  filenameBreakSegments,
  isPreviewableImage,
  splitFilenameForTile,
} from '@kortix/shared/session/attachment-tile';

/** The square every attachment is. `size-28` (~103px on the 0.23rem scale) —
 *  Jay's call, 2026-09-06: the 88px square read as cramped beside the name. */
export const TILE_SURFACE =
  'border-border bg-popover relative block size-28 shrink-0 overflow-hidden rounded-lg border text-left';

/**
 * The press/hover feel a tile gets ONLY when pressing it does something (opens
 * the file, opens the lightbox). A tile with no handler carries no promise.
 */
export const TILE_INTERACTIVE =
  'hover:bg-accent cursor-pointer transition-colors duration-fast active:scale-[0.96]';

/** The five tile rules live once in `@kortix/shared/session/attachment-tile`. */
export {
  LONG_NAME_THRESHOLD,
  NAME_TAIL_CHARS,
  attachmentExtension,
  filenameBreakSegments,
  isPreviewableImage,
  splitFilenameForTile,
} from '@kortix/shared/session/attachment-tile';

/**
 * Pasted text is a document card (Jay, 2026-12-24): a blue page, its name, its
 * size. It keeps the tiles' place in the row, not their square. Its text opens
 * on press; it is never drawn on the card.
 */
export const PASTE_SURFACE =
  'bg-muted/60 relative flex h-12 w-60 max-w-full shrink-0 items-center gap-2 overflow-hidden rounded-xl p-1.5 text-left';

/** The name a paste shows: `pasted-<id>.txt`. */
export function pastedTextName(id: string): string {
  return `pasted-${id}.txt`;
}

/** A paste too large to send inline goes out as this file (`nextPastedTextFileName`): the same card. */
export const PASTED_FILE = /^pasted-text-\d+\.txt$/;

/** A blue clipboard: text that was pasted, not a file someone picked. */
function PastedPage() {
  return (
    <svg aria-hidden viewBox="0 0 36 36" className="size-9 shrink-0">
      <rect x="6" y="5" width="24" height="28" rx="5" className="fill-kortix-blue" />
      <rect
        x="12"
        y="2.25"
        width="12"
        height="6.5"
        rx="3.25"
        className="fill-kortix-blue"
        stroke="var(--destructive-foreground)"
        strokeWidth="1.75"
      />
      <path
        d="M11.5 15.5h13M11.5 20.5h13M11.5 25.5h7"
        stroke="var(--destructive-foreground)"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export interface AttachmentTileProps {
  filename: string;
  mime?: string;
  /** A resolved image source (`data:`, `blob:`, `https:`). When present the
   *  tile is the picture; the badge sits over its corner. */
  imageSrc?: string | null;
  /** The picture's file on the agent's computer: its right-click menu copies the path. */
  imagePath?: string;
  /** A status mark in the corner opposite the badge (the composer's upload ring). No tile draws a spinner. */
  corner?: ReactNode;
  /** Covers the tile inside its clipped box (the composer's failure scrim). Inert tiles only: never with `onOpen`. */
  overlay?: ReactNode;
  /** Pressing the tile does this. Without it the tile is inert and says so. */
  onOpen?: () => void;
  className?: string;
  title?: string;
  /** Pasted text: the document card, with the name it shows. */
  pastedName?: string;
  /** The card's second line. Without it the line reads `TXT`. */
  bytes?: number;
  /** What the card's second line says instead of its size: its text could not be loaded. */
  note?: string;
}

export function AttachmentTile({
  filename,
  mime,
  imageSrc,
  imagePath,
  corner,
  overlay,
  onOpen,
  className,
  title,
  pastedName,
  bytes,
  note,
}: AttachmentTileProps) {
  const cardName = pastedName ?? (PASTED_FILE.test(filename) ? filename : undefined);
  const ext = attachmentExtension(filename, mime);
  const split = splitFilenameForTile(filename);
  // Uppercase, and that is what centres it. The badge centres the font's
  // content area — Roobert Mono ascends 1.016em and descends 0.234em, so that
  // middle sits 0.39em above the baseline, which is where the middle of a
  // capital is (cap height 0.70em). Lowercase only reaches the x-height
  // (0.50em): its body sits 0.1em ≈ 1.3px low at this size, and a descender
  // drags the ink another 1.3px down, so "svg" read visibly low (Jay,
  // 2026-09-06). Measured in Chromium at 2x: caps +0.2px off centre, "sv"
  // +1.5px, "svg" +2.7px. The `secondary` variant is `normal-case`; the
  // `uppercase` here wins in `cn`. The text stays lowercase in the DOM.
  const badge = ext ? (
    <Badge variant="secondary" size="xs" className="font-medium uppercase">
      {ext}
    </Badge>
  ) : null;
  const surface =
    cardName !== undefined
      ? // No press shrink on a paste (Jay, 2026-10-08).
        cn(PASTE_SURFACE, onOpen && 'hover:bg-muted cursor-pointer transition-colors duration-fast', className)
      : cn(TILE_SURFACE, onOpen && TILE_INTERACTIVE, className);
  const tileTitle = title ?? filename;

  // A picture is the whole tile: no badge over it. The image says what it is
  // better than `png` could, and a chip on a photo's corner is clutter.
  const picture = imageSrc && isPreviewableImage(filename, mime) ? imageSrc : null;
  const body = picture ? (
    <>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={picture} alt={filename} {...imagePathProps(imagePath)} className="size-full object-cover" draggable={false} />
      {corner && <span className="absolute right-2 bottom-2 flex">{corner}</span>}
    </>
  ) : cardName !== undefined ? (
    <>
      <PastedPage />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 pr-1">
        <span className="text-foreground truncate text-sm leading-tight font-medium">{cardName}</span>
        <span
          className={cn(
            'truncate text-xs leading-tight tabular-nums',
            note === undefined ? 'text-muted-foreground' : 'text-destructive',
          )}
        >
          {note ?? (bytes === undefined ? 'TXT' : formatFileSize(bytes))}
        </span>
      </span>
      {corner && <span className="flex shrink-0 pr-1">{corner}</span>}
    </>
  ) : (
    <>
      <span className="flex size-full flex-col justify-between gap-1 p-2">
        {/* `min-w-0` so the clamp can ellipsize; never `truncate` (nowrap
            defeats the two-line wrap). */}
        {split ? (
          <span className="text-foreground min-w-0 text-xs leading-tight font-medium">
            <span className="block truncate">{split.head}</span>
            <span className="block truncate">{split.tail}</span>
          </span>
        ) : (
          // Breaks only at `-`, `_`, a space or before the extension (`<wbr>`);
          // `break-words` splits a piece only when it alone is wider than the tile.
          <span className="text-foreground line-clamp-2 min-w-0 text-xs leading-tight font-medium break-words">
            {filenameBreakSegments(filename).map((segment, index) => (
              <Fragment key={index}>
                {index > 0 && <wbr />}
                {segment}
              </Fragment>
            ))}
          </span>
        )}
        <span className="flex items-end justify-between gap-1">
          {badge ?? <span />}
          {corner && <span className="flex shrink-0">{corner}</span>}
        </span>
      </span>
    </>
  );

  if (onOpen) {
    return (
      <button
        type="button"
        title={tileTitle}
        aria-label={cardName !== undefined ? tileTitle : undefined}
        onClick={(event) => {
          event.stopPropagation();
          onOpen();
        }}
        className={surface}
      >
        {body}
      </button>
    );
  }
  // An overlay carries its own tooltip (the composer's failure reason). A native
  // `title` over the same spot would open a second one.
  return (
    <span title={overlay ? undefined : tileTitle} className={surface}>
      {body}
      {overlay}
    </span>
  );
}

/**
 * The composer's corner "remove" control — a sibling of the tile, never a
 * child: the tile is `overflow-hidden` and the dot sits half outside its edge.
 */
export function AttachmentRemoveButton({
  filename,
  onRemove,
}: {
  filename: string;
  onRemove: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onRemove}
      aria-label={`Remove ${filename}`}
      className={cn(
        'absolute -top-1.5 -right-1.5 z-10 flex size-5 items-center justify-center',
        'bg-foreground text-background rounded-full',
        'hit-area-1',
        // Hidden at rest, revealed by hovering the tile (Jay, 2026-09-06). It
        // stays reachable where hover does not exist: keyboard focus, and
        // touch — a coarse pointer shows it always.
        'duration-fast opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100',
        'pointer-coarse:opacity-100',
      )}
    >
      <Close className="size-3" />
    </button>
  );
}
