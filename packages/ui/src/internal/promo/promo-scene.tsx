'use client';

import { ArrowUpIcon, CheckCircleIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { MobileStoreQr } from '../components/mobile-store-qr';
import { Chrome } from '../icons/chrome';
import { Claude } from '../icons/claude';
import { Kortix } from '../icons/kortix';
import { OpenAI } from '../icons/open-ai';
import { cn } from '../lib/utils';
import type { PromoId } from './promo-store';

/*
 * One product shot per card: one surface the eye lands on, real words only on
 * what the card is about, bars for the rest. The window behind it runs off the
 * bottom edge. No pattern and no color on the ground.
 */
const WINDOW = 'bg-popover text-popover-foreground smooth-shadow-ring absolute';

function Bar({ className }: { className: string }) {
  return <span className={cn('bg-foreground/8 block h-1.5 rounded-full', className)} />;
}

function WindowDots() {
  return (
    <span className="flex gap-1">
      {[0, 1, 2].map((dot) => (
        <span key={dot} className="bg-foreground/12 size-1.5 rounded-full" />
      ))}
    </span>
  );
}

function useInvoiceMonth(): string {
  return new Intl.DateTimeFormat(useLocale(), { month: 'long', timeZone: 'UTC' }).format(Date.UTC(2026, 10, 1));
}

/** Quick Entry over the app the person is in. */
function DesktopScene() {
  const t = useTranslations('appsModal.mock');
  return (
    <>
      <div className={cn(WINDOW, 'inset-x-8 top-5 h-44 rounded-xl')}>
        <div className="flex h-7 items-center border-b px-3">
          <WindowDots />
        </div>
      </div>
      <div className={cn(WINDOW, 'inset-x-4 top-18 flex h-12 items-center gap-2.5 rounded-2xl pr-2.5 pl-3.5 text-xs font-medium')}>
        <Kortix className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{t('ask')}</span>
        <span className="bg-primary text-primary-foreground flex size-7 shrink-0 items-center justify-center rounded-full">
          <ArrowUpIcon className="size-3.5" />
        </span>
      </div>
    </>
  );
}

/** A phone with a Kortix notification, and the code that installs the app. A narrow sidebar keeps the code. */
function PhoneScene() {
  return (
    <>
      <div className={cn(WINDOW, 'top-5 left-5 hidden h-56 w-28 rounded-3xl @min-[14rem]:block px-2 pt-6 text-center')}>
        <p className="text-2xl font-medium tabular-nums">9:41</p>
        <div className="bg-muted mt-4 flex items-center gap-2 rounded-xl p-2 text-left">
          <Kortix className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 space-y-1.5">
            <Bar className="bg-foreground/25 w-full" />
            <Bar className="w-3/5" />
          </span>
        </div>
      </div>
      <MobileStoreQr className="smooth-shadow-ring absolute top-9 right-1/2 origin-center translate-x-1/2 scale-125 border-0 @min-[14rem]:right-8 @min-[14rem]:translate-x-0" />
    </>
  );
}

/** Another AI chat, with a Kortix session's answer in it. */
function McpScene() {
  const t = useTranslations('appsModal.mock');
  const month = useInvoiceMonth();
  return (
    <>
      <div className={cn(WINDOW, 'top-4 right-4 left-10 h-40 rounded-xl')}>
        <OpenAI className="mt-2 mr-3 ml-auto size-4" />
      </div>
      <div className={cn(WINDOW, 'top-12 right-8 left-4 h-40 rounded-xl p-3 text-xs')}>
        <p className="bg-muted ml-auto w-fit max-w-full truncate rounded-xl px-3 py-1.5">{t('ask')}</p>
        <div className="mt-3 flex items-center gap-2">
          <Claude className="size-4 shrink-0" />
          <span className="truncate font-medium">{t('file', { month })}</span>
          <CheckCircleIcon weight="fill" className="text-kortix-green size-3.5 shrink-0" />
        </div>
      </div>
    </>
  );
}

/** A page in the person's own Chrome: the extension in the toolbar, the Kortix arrow on a button. */
function ChromeScene() {
  const t = useTranslations('appsModal.mock');
  const month = useInvoiceMonth();
  return (
    <div className={cn(WINDOW, 'inset-x-4 top-5 h-44 rounded-xl text-xs')}>
      <div className="flex h-9 items-center gap-2.5 border-b px-3">
        <Chrome className="size-4 shrink-0" />
        <span className="bg-muted h-5 min-w-0 flex-1 rounded-full" />
        <Kortix className="size-4 shrink-0" />
      </div>
      <p className="px-3 pt-3 font-medium">{t('invoices')}</p>
      <div className="flex h-11 items-center gap-3 px-3">
        <span className="min-w-0 flex-1 truncate capitalize">{month}</span>
        <span className="bg-secondary relative shrink-0 rounded-md px-2.5 py-1">
          {t('download')}
          <svg viewBox="0 0 20 20" className="absolute top-3.5 left-3/5 size-5">
            <path
              d="M2 1.5 17 9l-6.5 1.8L8 17.5z"
              className="fill-kortix-base stroke-popover"
              strokeWidth="1.2"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      </div>
    </div>
  );
}

/** A folder on this computer, and the question the person answers first. */
function ComputerScene() {
  const t = useTranslations('hardcodedUi.i18nComplete');
  return (
    <>
      <div className={cn(WINDOW, 'inset-x-8 top-5 h-44 rounded-xl')}>
        <div className="flex h-7 items-center border-b px-3">
          <WindowDots />
        </div>
      </div>
      <div className={cn(WINDOW, 'inset-x-4 bottom-5 rounded-xl p-3 text-xs font-medium')}>
        <p className="text-pretty">{t('textfe1a97562904')}</p>
        <div className="mt-2.5 flex gap-1.5">
          <span className="bg-secondary shrink-0 rounded-lg px-2.5 py-1">{t('text05a2d7332eb9')}</span>
          <span className="bg-primary text-primary-foreground truncate rounded-lg px-2.5 py-1">
            {t('text74deff8d23bc')}
          </span>
        </div>
      </div>
    </>
  );
}

const SCENES: Record<Exclude<PromoId, 'backup'>, () => ReactNode> = {
  desktop: DesktopScene,
  phone: PhoneScene,
  mcp: McpScene,
  chrome: ChromeScene,
  computer: ComputerScene,
};

/** The picture on a sidebar card. Drawn from tokens, so it follows the theme. A wide sheet centers it. */
export function PromoScene({ id }: { id: Exclude<PromoId, 'backup'> }) {
  const Scene = SCENES[id];
  return (
    <div aria-hidden className="bg-muted pointer-events-none h-28 w-full shrink-0 overflow-hidden select-none">
      {/* Drawn on a 160 px high sheet and shown at 70%, so the whole picture fits a small card. */}
      <div className="mx-auto h-full max-w-56">
        <div className="@container relative h-40 w-[calc(100%/0.7)] origin-top-left scale-70">
          <Scene />
        </div>
      </div>
    </div>
  );
}
