'use client';

import type { App } from '@kortix/sdk';
import { AppWindowIcon, type Icon } from '@phosphor-icons/react';

import { cn } from '../lib/utils';
import { Avatar, AvatarFallback, AvatarImage } from '../primitives/avatar';

/**
 * How long a loading icon leaves its slot empty before the glyph shows. A
 * cached icon is drawn inside it, so a list of Apps never flashes the glyph.
 */
const ICON_FALLBACK_DELAY_MS = 600;

/**
 * An App's icon: the image its own browser tab shows (`app.icon_url`). An App
 * with none, or whose image fails to load, shows `glyph`. The icon is drawn as
 * the App ships it: no tile, no tint, no outline. Decorative: the App's name
 * always sits beside it. Size it with `className` (default `size-4`).
 */
export function AppIcon({
  app,
  glyph: Glyph = AppWindowIcon,
  className,
}: {
  app: Pick<App, 'icon_url'>;
  /** The glyph for an App with no icon. Default `AppWindowIcon`. */
  glyph?: Icon;
  className?: string;
}) {
  const src = app.icon_url ?? null;
  return (
    <Avatar data-slot="app-icon" aria-hidden className={cn('size-4 rounded-none', className)}>
      {src ? <AvatarImage src={src} alt="" className="object-contain" /> : null}
      <AvatarFallback delayMs={src ? ICON_FALLBACK_DELAY_MS : 0} className="rounded-none bg-transparent">
        <Glyph className="text-muted-foreground size-full" />
      </AvatarFallback>
    </Avatar>
  );
}
