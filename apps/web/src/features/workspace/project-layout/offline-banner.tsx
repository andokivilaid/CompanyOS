'use client';

import { WifiSlashIcon } from '@phosphor-icons/react';
import { useTranslations } from '@/i18n/use-translations';

/**
 * This computer has no connection: one strip across the top of the page, under
 * the desktop app's tabs. It takes a row of its own, so it covers nothing; the
 * page below gives up the same height (globals.css, `data-kx-offline`).
 */
export function OfflineBanner() {
  const t = useTranslations('desktopApp');
  return (
    <div
      role="status"
      data-testid="offline-banner"
      className="kx-offline-banner kx-titlebar-row bg-kortix-orange/15 text-foreground animate-in fade-in-0 duration-normal flex shrink-0 items-center justify-center gap-2 px-3 text-sm"
    >
      <WifiSlashIcon className="text-kortix-orange size-4 shrink-0" />
      <span className="truncate">{t('offline')}</span>
    </div>
  );
}
