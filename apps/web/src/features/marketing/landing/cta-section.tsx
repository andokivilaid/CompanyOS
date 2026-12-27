'use client';

import {
  isWorkingSessionPath,
  useWorkingSessionCopy,
  useWorkingSessionHref,
} from '@/features/contact/working-session-copy';
import { DitherField } from '@/features/marketing/kit/dither-field';
import { cn } from '@kortix/ui';
import { MarketingButton } from '@/features/marketing/kit/marketing-button';
import { getLocalizedLandingContent } from '@/features/marketing/landing/content';
import { footerCtaFor } from '@/features/marketing/landing/footer-cta';
import { useAuth } from '@/features/providers/auth-provider';
import { useTranslations } from '@/i18n/use-translations';
import { trackCtaSignup } from '@/lib/analytics/gtm';
import { HoverPrefetchLink } from '@kortix/ui/internal/components/hover-prefetch-link';
import { latestProjectPath } from '@kortix/ui/internal/lib/onboarding/last-project-cookie';
import { ArrowRightIcon } from '@phosphor-icons/react';
import { usePathname } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';

/**
 * Closing CTA above the site map: a two-tone line that echoes the hero, two
 * actions, then the trust line. Copy lives in content.ts. A page can replace
 * the copy and both actions through `footer-cta.ts`, or pass `content` when an
 * action is not a link, as the Loopmaxxing page's Copy prompt is. The section
 * still draws the heading, the action row and the trust line.
 */
export type CtaContent = {
  title: string;
  subtitle: string;
  actions: ReactNode;
  trust?: string;
  /** Four `#RRGGBB` colors for the dither band above the title, instead of the brand blue. */
  palette?: readonly [string, string, string, string];
};

export function CtaSection({ content }: { content?: CtaContent } = {}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const { cta } = getLocalizedLandingContent(tI18nComplete);
  const { user } = useAuth();
  const working = useWorkingSessionCopy();
  const workingSessionHref = useWorkingSessionHref();
  const pathname = usePathname() ?? '/';
  const override = footerCtaFor(pathname, tI18nComplete);

  // `latestProjectPath` reads document.cookie, which the server pass cannot
  // see. Seeding with `/signup` keeps both passes identical and lets the row be a
  // real anchor: hydration adopts the remembered project afterwards. An anchor
  // is what gives the site's primary closing CTA middle-click, cmd-click and
  // "copy link address" — a button has none of them.
  //
  // `HoverPrefetchLink`, so an anonymous visitor scrolling past the footer does
  // not prefetch an authed route it will never open.
  const [launchHref, setLaunchHref] = useState('/signup');
  useEffect(() => {
    if (!user) return;
    const href = latestProjectPath(user.id);
    setLaunchHref((prev) => (prev === href ? prev : href));
  });

  if (!content && isWorkingSessionPath(pathname)) return null;

  const title = content?.title ?? override?.title ?? cta.title;
  const subtitle = content?.subtitle ?? override?.subtitle ?? cta.subtitle;
  const sub = !content && override?.sub;
  const trust = content ? content.trust : override ? undefined : cta.trust;
  const actions = content ? content.actions : override ? (
    <>
            <MarketingButton
              variant="primary"
              size="md"
              className="hit-area-y-1 w-full sm:w-auto sm:min-w-36"
              asChild
            >
              <HoverPrefetchLink href={override.primary.href}>
                {override.primary.label}
                <ArrowRightIcon />
              </HoverPrefetchLink>
            </MarketingButton>
            <MarketingButton
              variant="secondary"
              size="md"
              className="hit-area-y-1 w-full sm:w-auto sm:min-w-36"
              asChild
            >
              <a
                href={override.secondary.href}
                {...(override.secondary.external ? { target: '_blank', rel: 'noreferrer' } : {})}
              >
                {override.secondary.label}
              </a>
            </MarketingButton>
    </>
  ) : (
    <>
      <MarketingButton size="md" className="hit-area-y-1 w-full sm:w-auto sm:min-w-36" asChild>
        <HoverPrefetchLink href={workingSessionHref}>
          {working('cta')}
          <ArrowRightIcon />
        </HoverPrefetchLink>
      </MarketingButton>
      <MarketingButton variant="secondary" size="md" className="hit-area-y-1 w-full sm:w-auto sm:min-w-36" asChild>
        <HoverPrefetchLink href={launchHref} prefetch onClick={trackCtaSignup}>
          {cta.ctaPrimary}
        </HoverPrefetchLink>
      </MarketingButton>
    </>
  );

  return (
    <section id="cta" className="py-24 sm:py-30">
      {/* Buio's hero dither, as a flat field rather than an orb. It covers
          only the band above the heading and fades out before the title, so
          the copy sits on the plain surface. Two mask layers, added: a
          straight fade that ends at 150px across the full width, and a
          centred ellipse that carries the middle down to 300px. */}
      {/* A palette fades by thinning its dots, not by a mask, so its colors stay pure. */}
      <div
        className={cn(
          'pointer-events-none absolute inset-x-0 top-0 h-81.5',
          !content?.palette &&
            '[mask-image:linear-gradient(to_bottom,#000,transparent_150px),radial-gradient(50%_300px_at_50%_0,#000,transparent)]',
        )}
        aria-hidden
      >
        <DitherField className="text-kortix-base" palette={content?.palette} fade={content?.palette ? 'top' : undefined} />
      </div>

      <div className="relative z-10 mx-auto flex w-full max-w-2xl flex-col items-center px-6 text-center">
        <h2 className="text-foreground text-2xl font-medium tracking-tight text-balance md:text-3xl lg:text-4xl">
          {title}
          <span className="text-muted-foreground block">{subtitle}</span>
        </h2>
        {sub ? (
          <p className="text-muted-foreground mt-4 text-lg text-pretty">{sub}</p>
        ) : null}
        <div className="mt-8 flex w-full flex-col items-stretch gap-3 sm:w-auto sm:flex-row sm:items-center sm:justify-center">
          {actions}
        </div>
        {trust ? <p className="text-muted-foreground mt-6 text-sm text-pretty">{trust}</p> : null}
      </div>
    </section>
  );
}
