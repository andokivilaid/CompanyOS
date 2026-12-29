'use client';

import type { ReactNode, Ref } from 'react';

import { AnimatedCopyIcon } from '../../animated-copy-icon';
import { Copy } from '../../icons/copy';
import { useCopy } from '../hooks/use-copy';
import { SolidCheckIcon } from '../icons/solid-check-icon';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import Loading from '../../primitives/loading';

/**
 * What an Agent made, in the chat: a small card on the surface of the Agent's
 * own bubble. A tile is one row (the kind glyph and the name); a preview card
 * is a short picture of the thing, framed, over that row. The
 * whole card opens the thing: a link (an artifact) or a button (a file) laid
 * over it, with the one action above that cover, so no control sits inside
 * another.
 */

/** The radius ladder (D56) in px, for the corner classes a `shape` holds. */
const RADIUS_PX: Readonly<Record<string, number>> = {
  none: 0,
  xs: 2,
  sm: 4,
  md: 6,
  lg: 8,
  xl: 10,
  '2xl': 12,
  '3xl': 16,
  '4xl': 20,
  '5xl': 24,
  full: 9999,
};
const INSET_CLASS: readonly [number, string][] = [
  [8, 'rounded-lg'],
  [6, 'rounded-md'],
  [4, 'rounded-sm'],
  [2, 'rounded-xs'],
  [0, 'rounded-none'],
];
const CORNER = /^rounded(?:-(?:[tblrse]{1,2}))?-(none|xs|sm|md|lg|xl|[2-5]xl|full)$/;

/**
 * The corner of the page inset in a card of `shape`: "rounded-lg", or the
 * card's tightest corner when that is smaller, so an inner corner never looks
 * rounder than the card around it. Pure.
 */
export function insetCorner(shape: string): string {
  let tightest = RADIUS_PX.lg!;
  for (const token of shape.split(/\s+/)) {
    const size = CORNER.exec(token)?.[1];
    if (size) tightest = Math.min(tightest, RADIUS_PX[size]!);
  }
  return INSET_CLASS.find(([px]) => px <= tightest)![1];
}

/** The default corners: a card alone. A run of cards passes its joined corners. */
const DEFAULT_SHAPE = 'rounded-2xl'; // audit:allow a chat card, the radius of the bubble run it joins

const SURFACE = 'group/outcome bg-secondary text-secondary-foreground relative flex w-72 max-w-full min-w-0';

/** How the card opens what it shows: a link the host may route, or a handler. */
export type ChatOutcomeOpen = { label: string; title?: string } & (
  | { href: string; testId?: string; onOpen?: never }
  | { onOpen: () => void; href?: never; testId?: never }
);

/**
 * The cover: the card's one focus stop and click target, under the actions.
 * The full name is its tooltip: a tooltip on the name itself would lie over it
 * and take the click.
 */
function Cover({ open, titleText }: { open: ChatOutcomeOpen; titleText?: string }) {
  const className =
    'focus-visible:ring-ring absolute inset-0 cursor-pointer rounded-[inherit] outline-none focus-visible:ring-2';
  const cover =
    open.href !== undefined ? (
      <a
        href={open.href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={open.label}
        data-testid={open.testId}
        className={className}
      />
    ) : (
      <button type="button" aria-label={open.label} onClick={open.onOpen} className={className} />
    );
  const label = open.title ?? titleText;
  return label ? (
    <Hint label={label} side="top">
      {cover}
    </Hint>
  ) : (
    cover
  );
}

/** The card's row: the kind glyph, the name, and the action above the cover, on hover and focus (always on a touch screen). */
function Row({ glyph, title, note, action }: { glyph?: ReactNode; title: ReactNode; note?: string; action?: ReactNode }) {
  return (
    <div className="flex h-9 w-full min-w-0 items-center gap-2 pr-1 pl-2.5">
      {glyph}
      <span className="text-foreground min-w-0 flex-1 truncate text-sm">{title}</span>
      {note ? <span className="text-muted-foreground shrink-0 text-xs">{note}</span> : null}
      {action ? (
        <span className="duration-normal relative shrink-0 opacity-0 transition-opacity ease-out group-focus-within/outcome:opacity-100 group-hover/outcome:opacity-100 pointer-coarse:opacity-100">
          {action}
        </span>
      ) : null}
    </div>
  );
}

export type ChatOutcomePageState = 'loading' | 'ready' | 'failed';

/**
 * A preview card: the top of the thing's first page, inset, then the row.
 * A spinner holds the page while it loads; `fallback` (the kind glyph) shows
 * when it cannot. The page is a picture: no pointer, no focus, no reader.
 */
export function ChatOutcomeCard({
  shape = DEFAULT_SHAPE,
  open,
  glyph,
  title,
  titleText,
  note,
  action,
  state,
  fallback,
  pageRef,
  className,
  children,
}: {
  shape?: string;
  open: ChatOutcomeOpen;
  glyph?: ReactNode;
  title: ReactNode;
  /** The full name, for a name the header truncates. */
  titleText?: string;
  /** One quiet word after the name ("Updated"). */
  note?: string;
  action?: ReactNode;
  state: ChatOutcomePageState;
  fallback?: ReactNode;
  pageRef?: Ref<HTMLDivElement>;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div className={cn(SURFACE, 'flex-col', shape, className)}>
      <Cover open={open} titleText={titleText} />
      {/* No pointer here: a click on the page lands on the cover under it. */}
      <div
        ref={pageRef}
        className={cn('bg-background ring-border pointer-events-none relative mx-1.5 mt-1.5 aspect-video overflow-hidden ring-1', insetCorner(shape))}
      >
        <div
          aria-hidden
          inert
          className={cn(
            'absolute inset-0 select-none motion-safe:transition-opacity motion-safe:duration-moderate motion-safe:ease-out',
            state === 'ready' ? 'opacity-100' : 'opacity-0',
          )}
        >
          {children}
        </div>
        {state === 'loading' ? (
          <span className="absolute inset-0 grid place-items-center">
            <Loading className="text-muted-foreground" />
          </span>
        ) : null}
        {state === 'failed' ? <span className="absolute inset-0 grid place-items-center">{fallback}</span> : null}
      </div>
      <Row glyph={glyph} title={title} note={note} action={action} />
    </div>
  );
}

/** A tile: the row alone, for a file that does not read at card size. */
export function ChatOutcomeTile({
  shape = DEFAULT_SHAPE,
  open,
  glyph,
  title,
  note,
  action,
}: {
  shape?: string;
  open: ChatOutcomeOpen;
  glyph: ReactNode;
  /** A name drawn as a node needs its full text in `open.title`. */
  title: ReactNode;
  /** One quiet word after the name ("Updated"). */
  note?: string;
  action?: ReactNode;
}) {
  return (
    <div className={cn(SURFACE, shape)}>
      <Cover open={open} titleText={typeof title === 'string' ? title : undefined} />
      <Row glyph={glyph} title={title} note={note} action={action} />
    </div>
  );
}

const ACTION = 'text-muted-foreground hover:text-foreground';

/** The card's action: a small ghost icon button. */
export function ChatOutcomeAction({ label, onClick, busy = false, children }: { label: string; onClick: () => void; busy?: boolean; children: ReactNode }) {
  return (
    <Hint label={label} side="top">
      <Button
        variant="ghost"
        size="icon-xs"
        className={cn(ACTION, busy && 'disabled:opacity-100')}
        aria-label={label}
        aria-busy={busy}
        disabled={busy}
        onClick={onClick}
      >
        {busy ? <Loading className="text-muted-foreground" /> : children}
      </Button>
    </Hint>
  );
}

/** Copy, with the check in its place for a moment once the clipboard holds it. */
export function ChatOutcomeCopyAction({ label, copiedLabel, text }: { label: string; copiedLabel: string; text: () => string }) {
  const { copied, copy } = useCopy({ toast: false });
  return (
    <ChatOutcomeAction label={copied ? copiedLabel : label} onClick={() => void copy(text())}>
      <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
        <AnimatedCopyIcon copied={copied}>{copied ? <SolidCheckIcon /> : <Copy />}</AnimatedCopyIcon>
      </span>
    </ChatOutcomeAction>
  );
}
