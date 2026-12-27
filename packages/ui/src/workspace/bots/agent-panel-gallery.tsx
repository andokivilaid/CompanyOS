'use client';

import type { ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { Skeleton, SkeletonText } from '../../primitives/skeleton';
import type { Pinnable } from './agent-pins';
import { PinButton } from './agent-panel-toolbar';

/** Cards shown at first, and added by each Show more: every one draws a live page. */
export const GALLERY_PAGE = 12;

const GRID = 'grid grid-cols-1 gap-x-3 gap-y-5 @xs/gallery:grid-cols-2 @2xl/gallery:grid-cols-3 @5xl/gallery:grid-cols-4';
const FRAME = 'aspect-[16/10] rounded-lg';

/** A section's cards. `items` null draws the cards' skeleton, at the cards' own size. */
export function PanelGallery({ label, reveal, more, children }: { label: string; reveal?: string; /** Shows more cards. Absent: all are shown. */ more?: () => void; children: ReactNode[] | null }) {
  const t = useTranslations('botPage.panel');
  return (
    <div className="@container/gallery min-h-0 flex-1 overflow-y-auto px-3 pb-6">
      <ul aria-label={label} aria-busy={!children || undefined} className={cn(GRID, reveal)}>
        {children ??
          Array.from({ length: 6 }, (_, index) => (
            <li key={index} aria-hidden>
              <Skeleton className={cn(FRAME, 'py-0')} />
              <SkeletonText className="mt-2 text-sm" barClassName={index % 2 ? 'w-1/2' : 'w-2/3'} />
              <SkeletonText className="pl-5.5 text-xs" barClassName="w-1/4" />
            </li>
          ))}
      </ul>
      {more ? (
        <Button variant="outline" className="mt-5" onClick={more}>
          {t('showMore')}
        </Button>
      ) : null}
    </div>
  );
}

/** One artifact or App: its live first page, its name and one quiet line. It opens in a tab of the panel; ⌘-click opens its page. */
export function GalleryCard({
  href,
  title,
  glyph,
  preview,
  meta,
  pin,
  onOpen,
}: {
  href: string | null;
  title: string;
  glyph: ReactNode;
  preview: ReactNode;
  meta: ReactNode;
  pin: Pinnable;
  onOpen: () => void;
}) {
  return (
    <li className="group/card relative min-w-0">
      <div className={cn(FRAME, 'bg-muted relative overflow-hidden border')}>
        {preview}
        <span aria-hidden className="duration-fast group-hover/card:bg-hover absolute inset-0 transition-colors" />
      </div>
      <a
        href={href ?? undefined}
        // The page's link handler leaves it alone: this card opens it itself.
        data-no-panel
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          onOpen();
        }}
        className="after:focus-visible:ring-ring text-foreground mt-2 flex min-w-0 items-center gap-1.5 text-sm outline-none after:absolute after:inset-0 after:rounded-lg after:focus-visible:ring-2"
      >
        <span className="text-muted-foreground flex size-4 shrink-0 items-center justify-center [&_svg]:size-4">{glyph}</span>
        <span title={title} className="truncate">
          {title}
        </span>
      </a>
      <div className="min-w-0 pl-5.5">{meta}</div>
      <PinButton
        target={pin}
        className="bg-background hover:bg-background aria-pressed:text-foreground absolute top-2 right-2 z-10 border opacity-0 group-hover/card:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
      />
    </li>
  );
}
