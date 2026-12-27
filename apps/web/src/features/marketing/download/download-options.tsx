'use client';

import { useSyncExternalStore } from 'react';

import { AppleMark, ChromeMark, LinuxMark, PlayStoreMark, WindowsMark } from '@/components/brand/brand-logos';
import { Button } from '@/components/ui/marketing/button';
import { useTranslations } from '@/i18n/use-translations';
import Link from '@/components/site-link';
import { KORTIX_EXTENSION_STORE_URL } from '@kortix/ui/internal/chrome/extension';

import { DesktopCardImage, MobileCardImage } from './card-images';
import { localizedDownloadContent } from './content';
import type { DesktopOs, MobileOs, Platform } from '@kortix/ui/internal/lib/detect-os';
import {
  DESKTOP_ORDER,
  MOBILE_ORDER,
  detectPlatform,
  isMobilePlatform,
  normalizePlatform,
} from '@kortix/ui/internal/lib/detect-os';
import { MobileQrRow } from './mobile-qr-row';
import type { CardRow } from './platform-card';
import { PlatformCard } from './platform-card';
import { TerminalBlock } from './terminal-block';

const DESKTOP_MARKS: Record<DesktopOs, CardRow['Mark']> = {
  macos: AppleMark,
  windows: WindowsMark,
  linux: LinuxMark,
};

const MOBILE_MARKS: Record<MobileOs, CardRow['Mark']> = {
  ios: AppleMark,
  android: PlayStoreMark,
};

/**
 * The Desktop card, the Mobile card, the Chrome extension and the Terminal block of the public
 * /download page. In the app, Apps and extensions is the download surface and
 * links here for every installer (KRTX-5116).
 *
 * `sizes` is optional: the page resolves installer sizes from GitHub when it
 * prerenders. A missing size drops out of the meta line.
 *
 * The page is prerendered, so the visitor's platform is read here, in the
 * browser: `?platform=` first, then the user agent. A client navigation fills
 * the visitor's own button on its first frame. The prerendered HTML fills none
 * until hydration, never a wrong one. A phone visitor sees the Mobile card
 * first and no QR row (`pointer-coarse`), from the first paint.
 */
export function DownloadOptions({ sizes }: { sizes?: Partial<Record<DesktopOs, string>> }) {
  const detected = useSyncExternalStore(subscribeNever, visitorPlatform, noPlatformOnServer);
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tComputers = useTranslations('computers');
  const { desktopCard, mobileCard, desktopRows, mobileRows } =
    localizedDownloadContent(tI18nComplete);
  const onPhone = detected !== null && isMobilePlatform(detected);

  return (
    <div className="space-y-4">
      <div className="grid gap-4 md:grid-cols-2">
        <PlatformCard
          image={<DesktopCardImage />}
          title={desktopCard.title}
          description={
            <>
              {desktopCard.description}{' '}
              <Link
                href="/settings/computer"
                className="text-foreground underline underline-offset-4"
              >
                {tComputers('connectYourComputer')}
              </Link>
            </>
          }
          rows={DESKTOP_ORDER.map((os) => ({
            id: os,
            label: desktopRows[os].label,
            meta: [desktopRows[os].hint, sizes?.[os]].filter(Boolean).join(' · '),
            href: desktopRows[os].href,
            Mark: DESKTOP_MARKS[os],
          }))}
          filled={onPhone ? null : detected}
        />
        <PlatformCard
          // Desktop sits left and Mobile right at md+, always. On the stacked
          // phone layout a phone visitor sees the Mobile card first.
          className="max-md:pointer-coarse:order-first"
          image={<MobileCardImage />}
          title={mobileCard.title}
          description={mobileCard.description}
          aside={<MobileQrRow />}
          rows={MOBILE_ORDER.map((os) => ({
            id: os,
            label: mobileRows[os].label,
            meta: mobileRows[os].hint,
            href: mobileRows[os].href,
            external: true,
            Mark: MOBILE_MARKS[os],
          }))}
          // A phone visitor's own store gets the one solid button.
          filled={onPhone ? detected : null}
        />
      </div>
      <ChromeExtensionBlock />
      <TerminalBlock />
    </div>
  );
}

// The platform never changes while the page is open: nothing to subscribe to.
function subscribeNever(): () => void {
  return () => {};
}

function visitorPlatform(): Platform {
  return (
    normalizePlatform(new URLSearchParams(window.location.search).get('platform')) ??
    detectPlatform(window.navigator.userAgent)
  );
}

function noPlatformOnServer(): null {
  return null;
}

/**
 * Kortix in Chrome, public in the Chrome Web Store since 2026-11-21. One row,
 * the Terminal block's shape: the extension has no platform to pick. Its
 * strings are the in-app `chrome` ones, so every locale has them.
 */
function ChromeExtensionBlock() {
  const t = useTranslations('chrome');
  return (
    <section className="bg-popover flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-5 py-4">
      <ChromeMark className="text-foreground size-5 shrink-0" />
      <h2 className="text-foreground text-base font-medium">{t('pill')}</h2>
      <p className="text-muted-foreground w-full text-sm sm:w-auto sm:flex-1">{t('connectDescription')}</p>
      <Button asChild size="sm" variant="outline" className="shrink-0 active:scale-[0.96]">
        <Link href={KORTIX_EXTENSION_STORE_URL} target="_blank" rel="noopener noreferrer">
          {t('addToChrome')}
        </Link>
      </Button>
    </section>
  );
}
