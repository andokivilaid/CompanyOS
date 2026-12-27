'use client';

import { listConnectors } from '@kortix/sdk';
import { contract, FRESHNESS, qk } from '@kortix/sdk/react';
import { CircleDashedIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';

import { ConnectorLogo } from '../../../internal/connector-logo/connector-logo';
import { installedConnectorLogoSource, type ConnectorLogoSource } from '../../../internal/connector-logo/connector-logo-source';
import { useReducedMotion } from '../../../lib/reduced-motion';
import { cn } from '../../../lib/utils';
import { TextShimmer } from '../../../primitives/text-shimmer';

/** How long one app's card stands in the middle, its travel included (ms). */
const CARD_MS = 1_900;
/** The distance from one card to the next, in spacing steps: a card (`h-15`) and the gap under it. */
const PITCH = 17;
/** The cards around the middle one: a neighbour on each side, and one more waiting out of sight. */
const PLACES = [-2, -1, 0, 1, 2];
const TITLES = ['w-3/5', 'w-4/5', 'w-1/2'];

/**
 * The wait for suggestions, in the middle of the empty tab: one card per
 * connected app moves up to the middle, its name fades in,
 * and a suggestion is written on it as bars, never words: what the Agent finds
 * is unknown.
 * Before the server named the apps, the cards carry a suggestion's own glyph.
 * Reduced motion: the same picture, still.
 */
export function SuggestionSearch({ projectId, apps, text }: { projectId: string; /** The names the server gave (`BotSuggestionsRequestResponse.apps`). */ apps: readonly string[]; text: string }) {
  const reduced = useReducedMotion();
  const connectors = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    enabled: apps.length > 0,
    ...contract(FRESHNESS.connectors),
  }).data?.connectors;
  const cards = useMemo(
    () =>
      apps.map((name): SearchedApp => {
        const connector = connectors?.find((entry) => entry.name.trim() === name || entry.slug === name);
        return { name: connector?.name ?? name, logo: connector ? installedConnectorLogoSource(connector) : {} };
      }),
    [apps, connectors],
  );

  // It only grows, so the cards always move the same way. It starts past the places above the middle.
  const [middle, setMiddle] = useState(PLACES.length);
  useEffect(() => {
    if (reduced) return;
    const timer = setInterval(() => setMiddle((index) => index + 1), CARD_MS);
    return () => clearInterval(timer);
  }, [reduced]);

  return (
    // The bottom padding lifts the scene to the optical middle.
    <div className="flex h-full min-h-80 flex-col items-center justify-center gap-4 px-6 pb-12">
      <div aria-hidden className="relative h-44 w-full max-w-90 mask-y-from-70% mask-y-to-100%">
        {PLACES.map((place) => {
          const index = middle + place;
          return <SearchCard key={index} place={place} app={cards[index % cards.length]} title={TITLES[index % TITLES.length]!} />;
        })}
      </div>
      <p role="status" className="text-center text-sm text-balance">
        <TextShimmer>{text}</TextShimmer>
      </p>
    </div>
  );
}

interface SearchedApp {
  name: string;
  logo: ConnectorLogoSource;
}

/** One app's card. `place`: how many cards under the middle it stands. Its name and bars are written once it is there. */
function SearchCard({ place, app, title }: { place: number; app: SearchedApp | undefined; title: string }) {
  const written = place <= 0;
  const bar = cn(
    'bg-foreground/10 block origin-left rounded-full transition-transform duration-slower ease-out motion-reduce:transition-none',
    written ? 'scale-x-100' : 'scale-x-0',
  );
  return (
    <div
      className="bg-popover ring-border/60 dark:ring-foreground/15 absolute inset-x-5 top-1/2 flex h-15 items-center gap-3 rounded-2xl px-3.5 shadow-xs ring-1 transition-[transform,opacity] duration-slower ease-in-out motion-reduce:transition-none"
      style={{
        transform: `translateY(calc(-50% + var(--spacing) * ${place * PITCH})) scale(${place === 0 ? 1 : 0.92})`,
        opacity: place === 0 ? 1 : Math.abs(place) === 1 ? 0.6 : 0,
      }}
    >
      {app ? (
        <ConnectorLogo source={app.logo} size="md" />
      ) : (
        <span className="text-muted-foreground flex size-8 shrink-0 items-center justify-center">
          <CircleDashedIcon className="size-5" />
        </span>
      )}
      <span className="flex min-w-0 flex-1 flex-col gap-1.5">
        {app ? (
          <span
            className={cn(
              'text-foreground block h-5 truncate text-sm font-medium transition-opacity duration-slow motion-reduce:transition-none',
              !written && 'opacity-0',
            )}
          >
            {app.name}
          </span>
        ) : (
          <span className={cn(bar, 'h-2.5 delay-500', title)} />
        )}
        <span className={cn(bar, 'h-2 w-11/12 delay-700')} />
      </span>
      <span className={cn('bg-foreground/10 h-6 w-11 shrink-0 rounded-lg transition-opacity delay-1000 duration-slow motion-reduce:transition-none', !written && 'opacity-0')} />
    </div>
  );
}
