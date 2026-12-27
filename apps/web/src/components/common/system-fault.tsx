'use client';

import { shouldIgnoreBrowserRuntimeNoise } from '@kortix/ui/internal/lib/browser-error-noise';
import { truncate as sharedTruncate } from '@/lib/utils/string';
import { Button } from '@kortix/ui/button';
import * as Sentry from '@sentry/nextjs';
import { useTranslations } from '@/i18n/use-translations';
import { useEffect, useState } from 'react';
import { ErrorDetails } from './error-details';

type Diag = {
  url: string;
  timestampUtc: string;
  timezone: string;
  userAgent: string;
  language: string;
  viewport: string;
  online: string;
  env: string;
  sentryEventId: string;
};

const EMPTY = '—';

function truncate(value: string, max: number): string {
  return value ? sharedTruncate(value, max) : EMPTY;
}

export function SystemFaultView({
  error,
  reset,
  report = true,
}: {
  error: Error & { digest?: string };
  reset?: () => void;
  report?: boolean;
}) {
  const tI18nHardcoded = useTranslations('hardcodedUi');
  const [diag, setDiag] = useState<Diag | null>(null);

  useEffect(() => {
    const loc = typeof window !== 'undefined' ? window.location : undefined;
    const nav = typeof navigator !== 'undefined' ? navigator : undefined;
    const doc = typeof document !== 'undefined' ? document : undefined;
    const viewport =
      typeof window !== 'undefined'
        ? `${window.innerWidth}×${window.innerHeight}@${window.devicePixelRatio}x`
        : EMPTY;
    const timezone =
      typeof Intl !== 'undefined'
        ? Intl.DateTimeFormat().resolvedOptions().timeZone || EMPTY
        : EMPTY;

    let eventId = EMPTY;
    if (report && !shouldIgnoreBrowserRuntimeNoise({ message: error.message, error })) {
      console.error('[Kortix System Fault]', error);
      eventId =
        Sentry.captureException(error, {
          tags: { area: 'global-error-boundary' },
          extra: {
            href: loc?.href,
            pathname: loc?.pathname,
            search: loc?.search,
            hash: loc?.hash,
            referrer: doc?.referrer,
            userAgent: nav?.userAgent,
            viewport,
          },
        }) || EMPTY;
    }

    const now = new Date();
    setDiag({
      url: loc?.href || EMPTY,
      timestampUtc: now.toISOString(),
      timezone,
      userAgent: nav?.userAgent || EMPTY,
      language: nav?.language || EMPTY,
      viewport,
      online: typeof nav?.onLine === 'boolean' ? (nav.onLine ? 'yes' : 'no') : EMPTY,
      env: process.env.NEXT_PUBLIC_KORTIX_ENV || 'dev',
      sentryEventId: eventId,
    });
  }, [error, report]);

  const envLine = diag
    ? [
        diag.env,
        diag.viewport,
        diag.language,
        diag.online === 'yes' ? 'online' : diag.online === 'no' ? 'offline' : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : EMPTY;

  return (
    <main className="bg-background text-foreground flex min-h-dvh flex-col items-center justify-center gap-4 p-6 font-sans">
      <header className="flex flex-col items-center gap-1.5 text-center">
        <svg
          className="mb-2"
          width="26"
          height="22"
          viewBox="0 0 30 25"
          fill="currentColor"
          xmlns="http://www.w3.org/2000/svg"
          aria-hidden="true"
        >
          <path d="M25.56 24.92H29.83C29.83 19.63 26.94 15 22.62 12.46C26.94 9.91 29.83 5.29 29.83 0H25.56C25.56 5 21.89 9.19 17.07 10.17V0H12.8V10.17C7.95 9.2 4.3 5.02 4.3 0H0.04C0.04 5.29 2.93 9.91 7.25 12.46C2.93 15 0.04 19.63 0.04 24.92H4.3C4.3 19.9 7.95 15.71 12.8 14.75V24.92H17.07V14.75C21.91 15.71 25.56 19.9 25.56 24.92Z" />
        </svg>
        <h1 className="text-lg font-medium">
          {tI18nHardcoded.raw('autoComponentsCommonSystemFaultJsxTextSystemFault1e929d97')}
        </h1>
        <p className="text-muted-foreground max-w-md text-sm">
          {tI18nHardcoded.raw('autoComponentsCommonSystemFaultJsxTextTheAppFailedTo6f1872d0')}
        </p>
      </header>

      <ErrorDetails error={error} />

      <section
        className="border-border w-full max-w-md rounded-lg border p-3"
        aria-label={tI18nHardcoded.raw('i18nComplete.text268f14bbfe11')}
      >
        <div className="text-muted-foreground mb-1 text-xs font-medium">
          {tI18nHardcoded.raw('i18nComplete.text268f14bbfe11')}
        </div>
        <dl className="[&_dt]:text-muted-foreground grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs [&_dd]:font-mono [&_dd]:break-all">
          <dt>{tI18nHardcoded.raw('i18nComplete.text28e5ebabd9d8')}</dt>
          <dd>{diag?.url || EMPTY}</dd>
          <dt>{tI18nHardcoded.raw('i18nComplete.textb8e1f80bd70a')}</dt>
          <dd>{diag?.sentryEventId || EMPTY}</dd>
          <dt>{tI18nHardcoded.raw('i18nComplete.textb77349bf1fa9')}</dt>
          <dd>{envLine}</dd>
          <dt>{tI18nHardcoded.raw('i18nComplete.text336074805fc8')}</dt>
          <dd>{diag ? `${diag.timestampUtc} (${diag.timezone})` : EMPTY}</dd>
          <dt>{tI18nHardcoded.raw('i18nComplete.textd4f0bc5a29de')}</dt>
          <dd>{diag ? truncate(diag.userAgent, 180) : EMPTY}</dd>
        </dl>
      </section>

      <div className="flex gap-2">
        {reset ? (
          <Button onClick={reset}>
            {tI18nHardcoded.raw('autoComponentsCommonSystemFaultJsxTextTryAgaineb14b1c9')}
          </Button>
        ) : (
          <Button asChild>
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
            <a href="/">
              {tI18nHardcoded.raw('autoComponentsCommonSystemFaultJsxTextReturnHome8e955e59')}
            </a>
          </Button>
        )}
        <Button variant="outline" onClick={() => window.location.reload()}>
          {tI18nHardcoded.raw('i18nComplete.textbdc090ec61e3')}
        </Button>
      </div>

      <p className="text-muted-foreground text-center text-xs">
        {tI18nHardcoded.raw('autoComponentsCommonSystemFaultJsxTextIfThisPersistsContact38b14ac8')}{' '}
        <a className="text-foreground underline" href="mailto:support@kortix.ai">
          {tI18nHardcoded.raw('autoComponentsCommonSystemFaultJsxTextSupportKortixAi314bf854')}
        </a>
      </p>
    </main>
  );
}
