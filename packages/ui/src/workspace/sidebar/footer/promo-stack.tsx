'use client';

import { ArrowRightIcon, XIcon } from '@phosphor-icons/react';
import { useState } from 'react';

import { useTranslations } from '../../../i18n';
import { cn } from '../../../internal/lib/utils';
import { PromoScene } from '../../../internal/promo/promo-scene';
import type { PromoId } from '../../../internal/promo/promo-store';
import { Button } from '../../../primitives/button';
import Loading from '../../../primitives/loading';

/** One card of the stack. */
export interface PromoCard {
  id: Exclude<PromoId, 'backup'>;
  title: string;
  description: string;
  cta: string;
  onClick: () => void;
  pending?: boolean;
}

/** At most this many edges stand behind the front card, however many cards wait. */
const MAX_EDGES = 2;

/**
 * The sidebar's promos as one stack of cards: the front one shows the product
 * at work, and the edges behind it say how many wait. The arrow brings the
 * next card forward. The X puts the whole stack away, so closing a card never
 * answers with another one.
 *
 * Every card shares one grid cell, so the stack is as tall as its tallest card
 * and turning it never moves the session list. In flow, so a border and no
 * shadow. A short window (under 45rem) drops the picture.
 */
export function PromoStack({ cards, onClose }: { cards: readonly PromoCard[]; onClose: () => void }) {
  const t = useTranslations('promo');
  const tCommon = useTranslations('common');
  const [frontId, setFrontId] = useState<PromoId | null>(null);
  if (cards.length === 0) return null;
  // The first card when none was chosen, or when the chosen one left.
  const front = Math.max(0, cards.findIndex((card) => card.id === frontId));
  const edges = Math.min(MAX_EDGES, cards.length - 1);

  return (
    <li className="list-none" role="region" aria-label={t('label')}>
      <div className={cn('relative', edges === 1 && 'pt-2', edges === 2 && 'pt-4')}>
        {edges === 2 ? <span aria-hidden className="bg-background absolute inset-x-5 top-0 h-6 rounded-2xl border" /> : null}
        {edges > 0 ? (
          <span
            aria-hidden
            className={cn('bg-background absolute inset-x-2.5 h-6 rounded-2xl border', edges === 2 ? 'top-2' : 'top-0')}
          />
        ) : null}
        <div className="bg-background relative grid overflow-hidden rounded-2xl border">
          {cards.map((card, index) => (
            <div
              key={card.id}
              data-promo={card.id}
              inert={index !== front}
              className={cn(
                'col-start-1 row-start-1 flex min-w-0 origin-top flex-col transition-[opacity,translate,scale] ease-out motion-reduce:translate-y-0 motion-reduce:scale-100',
                // The next card comes forward from the edges behind; the last one goes back there, faster.
                index === front ? 'duration-moderate' : 'duration-fast -translate-y-1.5 scale-97 opacity-0',
              )}
            >
              <div className="[@media(max-height:45rem)]:hidden">
                <PromoScene id={card.id} />
              </div>
              <div className="flex flex-1 flex-col p-3.5">
                <p className="pr-7 text-sm font-medium text-balance">{card.title}</p>
                <p className="text-muted-foreground mt-1 mb-3 text-sm text-pretty">{card.description}</p>
                {/* The arrow stands at the right: a long label stops before it. */}
                <div className="mt-auto flex pr-8">
                  <Button variant="secondary" disabled={card.pending} aria-busy={card.pending || undefined} onClick={card.onClick} className="min-w-0">
                    {card.pending ? <Loading /> : null}
                    <span className="truncate">{card.cta}</span>
                  </Button>
                </div>
              </div>
            </div>
          ))}
          <div className="pointer-events-none col-start-1 row-start-1 flex flex-col items-end">
            <span aria-hidden className="h-40 shrink-0 [@media(max-height:45rem)]:hidden" />
            <div className="flex flex-1 flex-col items-end justify-between p-2.5 pb-3.5">
              <Button variant="ghost" size="icon-xs" aria-label={t('close')} onClick={onClose} className="text-muted-foreground pointer-events-auto">
                <XIcon />
              </Button>
              {cards.length > 1 ? (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={tCommon('next')}
                  onClick={() => setFrontId(cards[(front + 1) % cards.length]!.id)}
                  className="text-muted-foreground pointer-events-auto"
                >
                  <ArrowRightIcon />
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </li>
  );
}
