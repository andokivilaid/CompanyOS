'use client';

import { cn } from '@kortix/ui';
import { InteractionProvider } from '@kortix/ui/interaction-provider';
import { KORTIX_EXTENSION_STORE_URL } from '@kortix/ui/internal/chrome/extension';
import { BrandedStoreQr } from '@kortix/ui/internal/components/mobile-store-qr';
import { Chrome } from '@kortix/ui/internal/icons/chrome';
import type { DesktopOs, MobileOs, Platform } from '@kortix/ui/internal/lib/detect-os';
import {
  DESKTOP_ORDER,
  MOBILE_ORDER,
  detectPlatform,
  isMobilePlatform,
  normalizePlatform,
} from '@kortix/ui/internal/lib/detect-os';
import { useDeploymentCliInstallCommand } from '@kortix/ui/internal/lib/use-deployment-cli-install-command';
import { CopyButton } from '@kortix/ui/markdown';
import { useSyncExternalStore, type ComponentType } from 'react';

import { AppleMark, LinuxMark, PlayStoreMark, WindowsMark } from '@/components/brand/brand-logos';
import { MarketingButton } from '@/features/marketing/kit/marketing-button';
import { useTranslations } from '@/i18n/use-translations';
import { getEnv } from '@/lib/env-config';

import { AppPanel } from './app-panel';
import { localizedDownloadContent, type RowCopy } from './content';

const MARKS: Record<Platform, ComponentType<{ className?: string }>> = {
  macos: AppleMark,
  windows: WindowsMark,
  linux: LinuxMark,
  ios: AppleMark,
  android: PlayStoreMark,
};

const ORDER: readonly Platform[] = [...DESKTOP_ORDER, ...MOBILE_ORDER];
const NEW_TAB = { target: '_blank', rel: 'noopener noreferrer' } as const;

/**
 * The public /download page: the visitor's own device first, everything else in
 * one quiet row. In the app, Apps and extensions is the download surface and
 * links here for every installer (KRTX-5116).
 *
 * `sizes` is optional: the page resolves installer sizes from GitHub when it
 * prerenders. A missing size drops out of the meta line.
 *
 * The page is prerendered, so the visitor's platform is read here, in the
 * browser: `?platform=` first, then the user agent. The prerendered HTML names
 * no platform and offers all of them in the row, so it is never wrong. The heading and the button fade in once the browser answers.
 */
export function DownloadOptions({ sizes }: { sizes?: Partial<Record<DesktopOs, string>> }) {
  const platform = useSyncExternalStore(subscribeNever, visitorPlatform, noPlatformOnServer);
  const t = useTranslations('downloadPage');
  const { desktopRows, mobileRows } = localizedDownloadContent(useTranslations('hardcodedUi.i18nComplete'));
  const rows = { ...desktopRows, ...mobileRows };

  const known = platform !== null;
  const phone = known && isMobilePlatform(platform);
  const mine = platform ?? 'macos';
  const MineMark = MARKS[mine];
  const reveal = cn('transition-opacity duration-moderate ease-out', !known && 'opacity-0');

  return (
    <>
      <h1
        className={cn(
          'text-foreground text-3xl font-medium tracking-tight text-balance md:text-4xl lg:text-5xl',
          reveal,
        )}
      >
        {known ? t('titleFor', { platform: rows[mine].label }) : t('title')}
        <span className="text-muted-foreground block">{t(phone ? 'phoneLine' : 'desktopLine')}</span>
      </h1>

      <div className={cn('mt-8 flex flex-wrap items-center gap-x-4 gap-y-3', reveal, !known && 'invisible')}>
        <MarketingButton asChild size="md" className="hit-area-y-1">
          <a href={rows[mine].href} {...(phone ? NEW_TAB : {})}>
            <MineMark />
            {mine === 'ios'
              ? t('openAppStore')
              : mine === 'android'
                ? t('openGooglePlay')
                : t('downloadFor', { platform: rows[mine].label })}
          </a>
        </MarketingButton>
        {phone ? null : (
          <p className="text-muted-foreground text-sm tabular-nums">
            {[rows[mine].hint, sizes?.[mine as DesktopOs]].filter(Boolean).join(', ')}
          </p>
        )}
      </div>

      <AppPanel phone={known ? phone : null} alt={t('shotAlt')} />

      <div className="mt-16 grid gap-x-10 gap-y-12 lg:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="min-w-0">
          <h2 className="text-foreground text-base font-medium">{t('everywhereElse')}</h2>
          <ul className="mt-4 -ml-3 flex flex-wrap gap-1">
            {ORDER.filter((id) => id !== platform).map((id) => (
              <PlatformLink
                key={id}
                href={rows[id].href}
                label={rows[id].label}
                Mark={MARKS[id]}
                external={isMobilePlatform(id)}
                // Beside the QR code the stores are linked there, not twice.
                className={isMobilePlatform(id) && !phone ? 'hidden pointer-coarse:block' : undefined}
              />
            ))}
            <PlatformLink href={KORTIX_EXTENSION_STORE_URL} label={t('chromeExtension')} Mark={Chrome} external />
          </ul>
          <TerminalCommand support={t('terminalSupport')} />
        </div>
        {phone ? null : <PhoneApps rows={mobileRows} />}
      </div>
    </>
  );
}

function PlatformLink({
  href,
  label,
  Mark,
  external,
  className,
}: {
  href: string;
  label: string;
  Mark: ComponentType<{ className?: string }>;
  external: boolean;
  className?: string;
}) {
  return (
    <li className={className}>
      <a
        href={href}
        {...(external ? NEW_TAB : {})}
        className="hover:bg-foreground/5 outline-ring flex h-11 items-center gap-2.5 rounded-lg px-3 text-base transition-colors duration-fast focus-visible:outline-2"
      >
        <Mark className="size-4.5 shrink-0" />
        {label}
      </a>
    </li>
  );
}

/**
 * A computer visitor's way onto a phone. One code serves both stores: it opens
 * `/download/mobile`, which sends the phone to its own. Hidden on a touch-first
 * device, which is the phone the code would point to.
 */
function PhoneApps({ rows }: { rows: Record<MobileOs, RowCopy> }) {
  const t = useTranslations('mobileAppPromo');
  return (
    <section className="bg-card self-start rounded-3xl p-6 pb-4 pointer-coarse:hidden">
      <div className="flex items-center gap-5">
        <BrandedStoreQr />
        <div className="min-w-0">
          <h2 className="text-foreground text-base font-medium text-balance">{t('scanTitle')}</h2>
          <p className="text-muted-foreground mt-1.5 text-sm text-pretty">{t('scanDescription')}</p>
        </div>
      </div>
      <ul className="mt-3 -ml-3 flex flex-wrap gap-1">
        {MOBILE_ORDER.map((id) => (
          <PlatformLink key={id} href={rows[id].href} label={rows[id].label} Mark={MARKS[id]} external />
        ))}
      </ul>
    </section>
  );
}

/**
 * The CLI install command for this deployment. It wraps and never truncates: a
 * visitor reads what they are about to pipe into a shell. The support line
 * states the gap: there is no Windows CLI binary.
 */
function TerminalCommand({ support }: { support: string }) {
  const command = useDeploymentCliInstallCommand(getEnv().VERSION);
  return (
    <section className="mt-10">
      <h2 className="text-muted-foreground text-sm text-pretty">{support}</h2>
      <div className="bg-card mt-3 flex w-full max-w-2xl min-w-0 items-center gap-3 rounded-xl py-3 pr-3 pl-4">
        <code className="text-foreground min-w-0 flex-1 font-mono text-xs wrap-anywhere select-all">{command}</code>
        <InteractionProvider>
          <CopyButton code={command} className="shrink-0" />
        </InteractionProvider>
      </div>
    </section>
  );
}

// The platform never changes while the page is open: nothing to subscribe to.
function subscribeNever(): () => void {
  return () => {};
}

function visitorPlatform(): Platform {
  const asked = normalizePlatform(new URLSearchParams(window.location.search).get('platform'));
  if (asked) return asked;
  const detected = detectPlatform(window.navigator.userAgent);
  // An iPad sends a Mac's user agent by default. No Mac has a touch screen.
  return detected === 'macos' && window.navigator.maxTouchPoints > 1 ? 'ios' : detected;
}

function noPlatformOnServer(): null {
  return null;
}
