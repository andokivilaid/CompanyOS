'use client';

import { SystemFaultView } from '@/components/common/system-fault';
import { reloadForChunkLoadError } from '@kortix/ui/internal/lib/chunk-load-recovery';
import { defaultLocale, type Locale } from '@/i18n/config';
import { isLocale, normalizeLocale } from '@/i18n/locale';
import { NextIntlClientProvider, useTranslations } from '@/i18n/use-translations';
import { useEffect, useState } from 'react';
import './globals.css';

/**
 * The language of the page that crashed. A crash while the server renders
 * leaves Next's error document, which has no `lang`: then the path prefix
 * decides, and a path without one shows English.
 */
function crashedLocale() {
  const prefix = window.location.pathname.split('/')[1];
  return normalizeLocale(document.documentElement.lang) ?? (isLocale(prefix) ? prefix : defaultLocale);
}

/**
 * This page replaces the root layout, so no `I18nProvider` wraps it. Without
 * its own provider next-intl throws in production and the visitor gets Next's
 * error document. `next.config.ts` inlines the strings (`global-error-messages.ts`).
 */
export default function GlobalError(props: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const [locale] = useState(crashedLocale);
  return (
    <NextIntlClientProvider
      locale={locale}
      messages={JSON.parse(process.env.NEXT_PUBLIC_GLOBAL_ERROR_MESSAGES ?? '{}')[locale]}
    >
      <CrashDocument error={props.error} locale={locale} />
    </NextIntlClientProvider>
  );
}

function CrashDocument({ error, locale }: { error: Error & { digest?: string }; locale: Locale }) {
  const tI18nHardcoded = useTranslations('hardcodedUi');
  // A stale-deploy chunk-load failure self-heals with exactly one reload; while
  // it lands this boundary renders an empty document instead of the fault view.
  const [reloading, setReloading] = useState(false);

  useEffect(() => {
    if (reloadForChunkLoadError(error)) setReloading(true);
  }, [error]);

  if (reloading) return null;

  return (
    <html lang={locale}>
      <head>
        <meta charSet="utf-8" />
        <meta
          name="viewport"
          content={"width=device-width, initial-scale=1"}
        />
        <title>{tI18nHardcoded.raw('autoAppGlobalErrorJsxTextSystemFaulta2da19e4')}</title>
      </head>
      <body>
        <SystemFaultView error={error} />
      </body>
    </html>
  );
}
