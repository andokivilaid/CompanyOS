'use client';

import { ArrowUpIcon, CheckIcon, FilePdfIcon } from '@phosphor-icons/react';
import { DownloadIcon } from '../../icons/download';
import { useEffect, useState, type ReactNode } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { useReducedMotion } from '../hooks/use-reduced-motion';
import { Kortix } from '../icons/kortix';
import { cn } from '../lib/utils';

/**
 * A session in the person's own Chrome: asked for the latest invoice, it
 * presses Download on the billing page and the file lands in the chat.
 *
 * It plays once and rests on the result. Words stand only where the story is;
 * everything else is a quiet bar, and the window's foot fades out. Drawn from
 * tokens, so it follows the theme. The arrow with its name copies the
 * extension's own (`apps/chrome-extension/src/overlay.ts`). Blue marks Kortix
 * and nothing else.
 */
const MOCK_URL = 'billing.example.com';
const INVOICE = { month: Date.UTC(2026, 10, 1), amount: 240 };

/** When each beat starts, in ms: the arrow leaves, it presses, the file is there. */
const BEATS = [700, 1700, 1850] as const;
const PRESS = 2;
const DONE = BEATS.length;

/** The beat on screen. With reduced motion the scene is its result from the start. */
function useBeat(): number {
  const reduceMotion = useReducedMotion();
  const [beat, setBeat] = useState(0);
  useEffect(() => {
    const timers = BEATS.map((ms, index) => setTimeout(() => setBeat(index + 1), ms));
    return () => timers.forEach(clearTimeout);
  }, []);
  return reduceMotion ? DONE : beat;
}

/** Two states in one place, so the box keeps its size when one replaces the other. */
function Swap({
  done,
  before,
  after,
  className,
}: {
  done: boolean;
  before: ReactNode;
  after: ReactNode;
  className?: string;
}) {
  const layer = cn(
    'col-start-1 row-start-1 flex min-w-0 items-center gap-1.5 transition-opacity duration-normal ease-out',
    className,
  );
  return (
    <span className="grid min-w-0">
      <span className={cn(layer, done && 'opacity-0')}>{before}</span>
      <span className={cn(layer, !done && 'opacity-0')}>{after}</span>
    </span>
  );
}

/** A row of the page that is not the story. */
function FillerRow({ name, value }: { name: string; value: string }) {
  return (
    <div className="flex h-12 items-center justify-between border-t">
      <span className={cn('bg-foreground/8 h-1.5 rounded-full', name)} />
      <span className={cn('bg-foreground/8 h-1.5 rounded-full', value)} />
    </div>
  );
}

/** The extension's own arrow, tip at the top left, with the name it carries. */
function KortixCursor({ beat }: { beat: number }) {
  return (
    <span
      className={cn(
        'absolute top-[62%] right-12 z-10 transition-transform ease-in-out motion-reduce:transition-none',
        // Slower than the product's 300ms: it crosses half the window, and the eye has to follow it.
        beat < PRESS ? 'duration-[900ms]' : 'duration-slow',
        beat === 0 && '-translate-x-24 translate-y-32',
        // Off the button, so the result is not under it.
        beat === DONE && 'translate-x-2 translate-y-4',
      )}
    >
      <svg
        viewBox="0 0 20 20"
        className={cn(
          'block size-5.5 origin-top-left transition-transform duration-fast ease-out motion-reduce:transition-none',
          beat === PRESS && 'scale-85',
        )}
      >
        <path
          d="M2 1.5 17 9l-6.5 1.8L8 17.5z"
          className="fill-kortix-base stroke-white"
          strokeWidth="1.2"
          strokeLinejoin="round"
        />
      </svg>
      <span className="bg-kortix-base absolute top-4 left-3.5 rounded-full px-2 py-0.5 text-xs font-medium text-white">
        Kortix
      </span>
    </span>
  );
}

export function ChromeMock({ className }: { className?: string }) {
  const t = useTranslations('appsModal.mock');
  const locale = useLocale();
  const beat = useBeat();
  const done = beat === DONE;
  const month = new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' }).format(INVOICE.month);
  const amount = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol' }).format(INVOICE.amount);

  return (
    <div aria-hidden="true" className={cn('@container relative h-80 select-none', className)}>
      <div className="bg-background absolute inset-0 rounded-t-xl border border-b-0 mask-b-from-60% @lg:left-10">
        <div className="flex h-10 items-center gap-3 border-b px-3.5">
          <span className="flex gap-1.5">
            <span className="bg-foreground/12 size-2.5 rounded-full" />
            <span className="bg-foreground/12 size-2.5 rounded-full" />
            <span className="bg-foreground/12 size-2.5 rounded-full" />
          </span>
          <span className="bg-muted text-muted-foreground mx-auto flex h-6 w-1/2 items-center justify-center rounded-full text-xs">
            {MOCK_URL}
          </span>
          <Kortix className="size-3.5" />
        </div>
        <div className="px-4 pt-6 @lg:pr-5 @lg:pl-48">
          <p className="pb-3 text-sm font-medium">{t('invoices')}</p>
          <div className="flex h-12 items-center gap-2.5 border-t text-sm @lg:gap-4">
            <span className="min-w-0 flex-1 truncate first-letter:uppercase">{month}</span>
            <span className="tabular-nums">{amount}</span>
            <span className="bg-secondary relative shrink-0 rounded-lg px-2.5 py-1 text-xs font-medium">
              <Swap
                done={done}
                className="justify-center"
                before={
                  <>
                    <DownloadIcon className="size-3.5 shrink-0" />
                    {t('download')}
                  </>
                }
                after={
                  <>
                    <CheckIcon weight="bold" className="size-3.5 shrink-0" />
                    {t('saved')}
                  </>
                }
              />
              <KortixCursor beat={beat} />
            </span>
          </div>
          <FillerRow name="w-16" value="w-24" />
          <FillerRow name="w-20" value="w-20" />
          <FillerRow name="w-14" value="w-24" />
        </div>
      </div>
      {/* The chat that asked for it: over the page's margin, or its filler on a phone. */}
      <div className="bg-popover smooth-shadow-ring-sm absolute bottom-6 left-2 flex w-52 flex-col gap-3 rounded-xl p-3 text-xs @lg:top-24 @lg:bottom-auto @lg:left-px">
        <span className="bg-muted self-end rounded-lg px-2.5 py-1.5 text-pretty">{t('ask')}</span>
        <Swap
          done={done}
          before={
            <>
              <span className="bg-kortix-base mx-1 size-2 shrink-0 rounded-full" />
              <span className="text-muted-foreground truncate">{t('working')}</span>
            </>
          }
          after={
            <>
              <FilePdfIcon weight="fill" className="text-muted-foreground size-4 shrink-0" />
              <span className="truncate">{t('file', { month })}</span>
            </>
          }
        />
        <span className="text-muted-foreground flex items-center justify-between gap-2 rounded-lg border py-1 pr-1 pl-2.5">
          <span className="truncate">{t('composer')}</span>
          <span className="bg-muted flex size-5 shrink-0 items-center justify-center rounded-md">
            <ArrowUpIcon className="size-3" />
          </span>
        </span>
      </div>
    </div>
  );
}
