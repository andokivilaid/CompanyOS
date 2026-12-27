'use client';

import { CreditCardIcon, EnvelopeSimpleIcon, GlobeIcon, MonitorIcon, PhoneIcon, PlugIcon, VaultIcon } from '@phosphor-icons/react';
import { useState, type ComponentType } from 'react';

import { Discord } from '../icons/discord';
import { MicrosoftTeams } from '../icons/microsoft-teams';
import { Slack } from '../icons/slack';
import { Telegram } from '../icons/telegram';
import { cn } from '../lib/utils';
import {
  resolveConnectorLogo,
  type ConnectorLogoSource,
  type NativeConnectorApp,
} from './connector-logo-source';

export type { ConnectorLogoSource } from './connector-logo-source';

const TILE = {
  xs: 'size-5 rounded-md',
  sm: 'size-6 rounded-md',
  md: 'size-8 rounded-lg',
  lg: 'size-9 rounded-lg',
  xl: 'size-14 rounded-2xl',
} as const;

/** A brand logo on the muted tile. */
const BRAND_ON_TILE = { xs: 'size-2.5', sm: 'size-3', md: 'size-3.5', lg: 'size-5.5', xl: 'size-6' } as const;
const MARK = { xs: 'size-3', sm: 'size-3.5', md: 'size-4', lg: 'size-5', xl: 'size-7' } as const;

/**
 * Dark theme only: a catalogue logo sits on an always-light tile (the same
 * rule as `LOGO_TILE_BACKGROUND`), so a near-black transparent mark (GitHub,
 * Brandfetch) keeps its contrast. The inset lives inside the tile, so a
 * full-bleed square logo fills it edge to edge with no second frame.
 */
const DARK_LOGO_TILE = 'dark:bg-white';
const DARK_LOGO_INSET = { xs: 'dark:p-px', sm: 'dark:p-0.5', md: 'dark:p-0.5', lg: 'dark:p-1', xl: 'dark:p-1.5' } as const;

export type ConnectorLogoSize = keyof typeof TILE;

/**
 * Catalogue logos drawn as one near-black shape. Bare on the dark theme they
 * vanish, so they invert there (GitHub's mark turns white, as GitHub draws it
 * on dark). The browser cannot read the pixels of these cross-origin images,
 * so this is a list, not a measurement: add a slug when a new dark mark shows up.
 */
const DARK_MONO_LOGOS: ReadonlySet<string> = new Set([
  'github', 'notion', 'vercel', 'cursor', 'cal', 'calcom', 'render', 'wordpress', 'threads', 'nextjs', 'railway', 'unsplash',
]);

function isDarkMonoLogo(slug: string | null | undefined, src: string): boolean {
  const fromUrl = /logos\.composio\.dev\/api\/([^/?#]+)/.exec(src)?.[1];
  const key = (fromUrl ? decodeURIComponent(fromUrl) : (slug ?? '')).toLowerCase().replace(/^composio:/, '');
  return DARK_MONO_LOGOS.has(key);
}

/**
 * The marks of the Kortix-built connectors, as their channel banners draw
 * them; brand marks keep their colours. `apps/web/public/connector-icons/<app>.svg`
 * is this mark rendered on its tile (`connector-mark-files.tsx`), so the URL
 * the API catalogue sends and this component are one image.
 */
export const NATIVE_MARK: Record<NativeConnectorApp, { Mark: ComponentType<{ className?: string }>; brand: boolean }> = {
  slack: { Mark: Slack, brand: true },
  teams: { Mark: MicrosoftTeams, brand: true },
  telegram: { Mark: Telegram, brand: true },
  discord: { Mark: Discord, brand: true },
  email: { Mark: EnvelopeSimpleIcon, brand: false },
  phone: { Mark: PhoneIcon, brand: false },
  computer: { Mark: MonitorIcon, brand: false },
  vault: { Mark: VaultIcon, brand: false },
  payments: { Mark: CreditCardIcon, brand: false },
  browser: { Mark: GlobeIcon, brand: false },
};

/**
 * The tile a mark sits on: the channel banner's (background, hairline border).
 * `bare` drops the tile: no fill, no border, and the mark fills the box.
 */
function MarkTile({
  size,
  bare,
  className,
  children,
}: {
  size: ConnectorLogoSize;
  bare?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex shrink-0 items-center justify-center',
        !bare && 'bg-background border',
        TILE[size],
        className,
      )}
    >
      {children}
    </span>
  );
}

/**
 * A connector's logo — the only one. Every connector, app and account surface
 * renders this, so the same app shows the same mark everywhere
 * (`connector-logo-source.ts` holds the rule).
 *
 * Kortix-built connectors and connectors with no logo draw a mark on the
 * banner tile. A catalogue logo is the bare image in the light theme: its own
 * shape is the edge. In the dark theme it sits on a light tile (`DARK_LOGO_TILE`).
 * A URL that fails to load latches per URL (a swapped URL gets a fresh try)
 * and shows the neutral fallback, so "missing" and "broken" look identical.
 *
 * `bare` draws the logo alone, with no tile behind it in either theme: the
 * mark or image fills the box with no inset. A plain line glyph keeps a muted tile. For a row whose own surface is
 * the ground (the colleague access card). A near-black single-colour logo
 * inverts on the dark theme (`DARK_MONO_LOGOS`) so it never disappears.
 */
export function ConnectorLogo({
  source,
  size = 'lg',
  bare = false,
  muted = false,
  className,
}: {
  source: ConnectorLogoSource;
  size?: ConnectorLogoSize;
  bare?: boolean;
  /** A Kortix-built mark on the muted tile, brand logos too: a list where every row's icon is one shape. */
  muted?: boolean;
  className?: string;
}) {
  const logo = resolveConnectorLogo(source);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (logo.kind === 'native') {
    const { Mark, brand } = NATIVE_MARK[logo.app];
    // A brand logo has a shape of its own. A plain line glyph (Email, Phone) has none: blown up to fill
    // the box it reads heavier than the logos beside it, so it keeps an icon's size on a quiet tile.
    if (muted || (bare && !brand)) {
      return (
        <MarkTile size={size} className={cn('bg-muted', className)}>
          {/* A logo fills its box; a line glyph keeps a margin inside it. One step smaller, the logo's ink matches the glyph's. */}
          <Mark className={cn('shrink-0', brand ? BRAND_ON_TILE[size] : cn(MARK[size], 'text-foreground'))} />
        </MarkTile>
      );
    }
    return (
      <MarkTile size={size} bare={bare} className={className}>
        <Mark className={cn('shrink-0', bare ? 'size-full' : MARK[size], !brand && 'text-muted-foreground')} />
      </MarkTile>
    );
  }
  if (logo.kind === 'none' || failedUrl === logo.src) {
    return (
      <MarkTile size={size} bare={bare} className={className}>
        <PlugIcon className={cn('text-muted-foreground shrink-0', MARK[size])} />
      </MarkTile>
    );
  }
  return (
    <span
      aria-hidden
      className={cn(
        'flex shrink-0 items-center justify-center overflow-hidden',
        TILE[size],
        !bare && DARK_LOGO_TILE,
        className,
      )}
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- third-party logos on arbitrary hosts; the Next loader adds nothing */}
      <img
        src={logo.src}
        alt=""
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        draggable={false}
        className={cn(
          'size-full object-contain select-none',
          !bare && TILE[size],
          !bare && DARK_LOGO_INSET[size],
          bare && isDarkMonoLogo(source.slug, logo.src) && 'dark:invert',
        )}
        onError={() => setFailedUrl(logo.src)}
      />
    </span>
  );
}
