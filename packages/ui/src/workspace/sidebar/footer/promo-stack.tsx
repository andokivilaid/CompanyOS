'use client';

import { ArrowRightIcon, XIcon } from '@phosphor-icons/react';
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'motion/react';
import { useState, type ReactNode } from 'react';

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

/** Where a card stands: in front, then two edges behind it. The rest wait unseen at the last edge. */
const PLACES = ['', '-translate-y-2 scale-x-94', '-translate-y-4 scale-x-88'] as const;

/** A closed card leaves toward the person in 150 ms, while the next one is already on its way to the front. */
const LEAVE = { duration: 0.15, ease: [0.23, 1, 0.32, 1] } as const;
const HERE = { opacity: 1, transform: 'translateY(0px) scale(1)' };
const GONE = { opacity: 0, transform: 'translateY(8px) scale(0.97)' };

/**
 * The sidebar's promos as one stack of cards: the front one shows the product
 * at work, and the edges behind it are the next ones. The arrow sends the
 * front card to the back. The X closes the front card alone, and the card
 * behind it moves up. Both take a press at any moment: nothing waits for the
 * motion before it.
 *
 * Every card shares one grid cell, so the stack is as tall as its tallest card
 * and turning it never moves the session list. In flow, so a border and no
 * shadow. A short window (under 45rem) drops the picture.
 */
export function PromoStack({ cards, onClose }: { cards: readonly PromoCard[]; onClose: (id: PromoCard['id']) => void }) {
  const t = useTranslations('promo');
  const tCommon = useTranslations('common');
  const [frontId, setFrontId] = useState<PromoId | null>(null);
  // The first card when none was chosen, or when the chosen one left.
  const front = Math.max(0, cards.findIndex((card) => card.id === frontId));
  const next = cards[(front + 1) % cards.length];
  const edges = Math.min(PLACES.length, cards.length) - 1;

  return (
    <AnimatePresence initial={false}>
      {cards.length > 0 ? (
        <Leaving key="stack" as="li" role="region" aria-label={t('label')} className="list-none">
          <div className={cn('grid', edges === 1 && 'pt-2', edges === 2 && 'pt-4')}>
            <AnimatePresence initial={false}>
              {cards.map((card, index) => (
                <Card key={card.id} card={card} depth={(index - front + cards.length) % cards.length} />
              ))}
            </AnimatePresence>
            {/* The controls stand still over the cards, so a second press on the X closes the next card. */}
            <div className="pointer-events-none z-20 col-start-1 row-start-1 flex flex-col items-end">
              <span aria-hidden className="h-28 shrink-0 [@media(max-height:45rem)]:hidden" />
              <div className="flex flex-1 flex-col items-end justify-between border border-transparent p-2 pb-3">
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t('close')}
                  onClick={() => {
                    // The one behind it comes forward, also after the arrow turned the stack.
                    setFrontId(next!.id);
                    onClose(cards[front]!.id);
                  }}
                  className="text-muted-foreground pointer-events-auto"
                >
                  <XIcon />
                </Button>
                {cards.length > 1 ? (
                  <Button variant="ghost" size="icon-sm" aria-label={tCommon('next')} onClick={() => setFrontId(next!.id)} className="text-muted-foreground pointer-events-auto">
                    <ArrowRightIcon />
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        </Leaving>
      ) : null}
    </AnimatePresence>
  );
}

/** A box that fades out, and with motion on also moves, before it leaves the page. */
function Leaving({ as, className, children, ...props }: { as: 'li' | 'div'; className?: string; children: ReactNode; role?: string; 'aria-label'?: string }) {
  const still = useReducedMotion();
  const present = useIsPresent();
  const Box = motion[as];
  return (
    <Box {...props} inert={!present} className={className} animate={HERE} exit={still ? { opacity: 0 } : GONE} transition={LEAVE}>
      {children}
    </Box>
  );
}

function Card({ card, depth }: { card: PromoCard; depth: number }) {
  const present = useIsPresent();
  return (
    <div
      data-promo={card.id}
      data-leaving={!present || undefined}
      inert={!present || depth > 0}
      // The closed card stays on top until it is gone.
      style={{ zIndex: present ? 10 - depth : 11 }}
      className={cn(
        'col-start-1 row-start-1 grid min-w-0 origin-top transition-[opacity,translate,scale] duration-moderate ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-opacity',
        PLACES[Math.min(depth, PLACES.length - 1)],
        depth >= PLACES.length && 'opacity-0',
      )}
    >
      <Leaving as="div" className="bg-background flex min-w-0 flex-col overflow-hidden rounded-2xl border">
        <div className="[@media(max-height:45rem)]:hidden">
          <PromoScene id={card.id} />
        </div>
        <div className="flex flex-1 flex-col p-3">
          <p className="pr-6 text-sm font-medium text-balance">{card.title}</p>
          {/* Two lines on every card, so the stack keeps its height as cards leave. */}
          <p className="text-muted-foreground mt-0.5 mb-2.5 min-h-[2lh] text-xs text-pretty">{card.description}</p>
          {/* The arrow stands at the right: a long label stops before it. */}
          <div className="mt-auto flex pr-8">
            <Button variant="secondary" size="sm" disabled={card.pending} aria-busy={card.pending || undefined} onClick={card.onClick} className="min-w-0 shrink">
              {card.pending ? <Loading /> : null}
              <span className="truncate">{card.cta}</span>
            </Button>
          </div>
        </div>
      </Leaving>
    </div>
  );
}
