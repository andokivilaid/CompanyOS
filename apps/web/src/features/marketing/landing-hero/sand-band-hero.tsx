'use client';

import { WorkingSessionEntry } from '@/features/contact/working-session-entry';
import { useTranslations } from '@/i18n/use-translations';
import { trackCtaSignup } from '@/lib/analytics/gtm';
import { AgentSetupCta } from '@/features/marketing/agent-setup/agent-setup-cta';
import { MarketingButton } from '@/features/marketing/kit/marketing-button';
import { DitherField } from '@/features/marketing/kit/dither-field';
import Link from 'next/link';

import { WorkspaceFramework } from './workspace-framework';

/**
 * Landing hero, Paper "Kortix 2" Hero D (Accrue layout): the two-tone
 * headline on white, then a band between the page's rails
 * that carries the live session window (HVM-0, `SessionWindow`).
 *
 * Paper → kit: ink #1f1f1f = foreground, surface-1 #f4f4f4 = card,
 * #fafafa = sidebar, #a6a6a6 = muted-foreground, 12/11px mono = text-xs.
 */
export function SandBandHero() {
  const t = useTranslations('hardcodedUi.componentsHomeNavbar');
  const tHome = useTranslations('home');

  return (
    <section id="hero" className="relative">
      <div className="relative flex flex-col gap-7.5 px-8 pt-32 pb-18 lg:px-28 lg:pt-40">
        {/* The title and one sentence on what it is. */}
        <div className="flex flex-col gap-4 lg:gap-5">
          <h1 className="text-foreground text-3xl font-medium tracking-tight sm:text-4xl lg:text-[44px] lg:leading-13">
            The CompanyOS
          </h1>
          <p className="text-muted-foreground max-w-2xl text-base text-pretty sm:text-lg md:text-xl">
            {tHome('heroDescription')}
          </p>
        </div>

        <div className="flex flex-col gap-4 pt-2">
          <WorkingSessionEntry source="landing-hero" />
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <MarketingButton variant="secondary" size="md" className="hit-area-y-1" asChild>
              <Link href="/signup" onClick={trackCtaSignup}>{t('line312JsxTextGetStarted')}</Link>
            </MarketingButton>
            <AgentSetupCta source="homepage" />
          </div>
        </div>
      </div>

      {/* Band row: hairlines top and bottom across the page, a plain band
          between the rails. */}
      <div className="kx-rail-fade relative border-y px-4 lg:px-17">
        <div className="bg-card relative flex flex-col items-center gap-7 overflow-hidden px-4 py-7 lg:gap-10 lg:px-0 lg:pt-17 lg:pb-10">
          {/* The brand blue, as a dither field rising from the bottom of the band behind the board. */}
          <div aria-hidden className="pointer-events-none absolute inset-x-0 top-1/3 bottom-0 opacity-60 [mask-image:linear-gradient(to_bottom,transparent,#000_70%)]">
            <DitherField className="text-kortix-base" />
          </div>
          {/* The walkthrough keeps the hero's dev dimensions: max-w-304 wide,
              a 1264 × 860 board, in the same band padding. */}
          <div id="demo" className="relative w-full max-w-304 scroll-mt-24">
            <WorkspaceFramework />
          </div>
          {/* What the two views show, in one line. */}
          <p className="text-foreground px-4 text-center text-base font-medium text-balance">
            A workspace and command center for people. A backend framework for agents underneath.{' '}
            <span className="text-muted-foreground">
              The same project, as files in a git repo you own.
            </span>
          </p>
        </div>
      </div>
    </section>
  );
}
