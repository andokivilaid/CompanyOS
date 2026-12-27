'use client';

import { ChatTeardropTextIcon, ClockCounterClockwiseIcon } from '@phosphor-icons/react';
import { useState, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import { Hint } from '../../primitives/hint';

/** What stands at the right of the work: what happened to it, or the session it came from. */
export type ReviewSide = 'activity' | 'session';

const KEY = 'kortix:review-side';

/** The Review page's own choice, kept for the next review. `null`: closed. */
export function useReviewSide(): [ReviewSide | null, (side: ReviewSide | null) => void] {
  const [side, setSide] = useState<ReviewSide | null>(() => {
    try {
      const saved = localStorage.getItem(KEY);
      return saved === 'session' || saved === 'closed' ? (saved === 'closed' ? null : saved) : 'activity';
    } catch {
      return 'activity';
    }
  });
  return [
    side,
    (next) => {
      setSide(next);
      try {
        localStorage.setItem(KEY, next ?? 'closed');
      } catch {
        // Private windows refuse storage: the choice lasts while the page is open.
      }
    },
  ];
}

/** One button for each side panel. The lit one is open; pressing it closes it. */
export function ReviewSideButtons({ side, has, onSide }: {
  side: ReviewSide | null;
  /** The panels this review has. */
  has: Record<ReviewSide, boolean>;
  onSide: (side: ReviewSide | null) => void;
}) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const tPage = useTranslations('hardcodedUi.reviewPage');
  const button = (name: ReviewSide, label: string, icon: ReactNode) =>
    has[name] ? (
      <Hint label={label} side="bottom">
        <Button
          variant="ghost"
          size="icon"
          aria-label={label}
          aria-pressed={side === name}
          data-testid={`review-side-${name}`}
          onClick={() => onSide(side === name ? null : name)}
          className="text-muted-foreground hover:text-foreground aria-pressed:bg-accent aria-pressed:text-foreground"
        >
          {icon}
        </Button>
      </Hint>
    ) : null;
  return (
    <>
      {button('activity', t('history'), <ClockCounterClockwiseIcon />)}
      {button('session', tPage('filter.session'), <ChatTeardropTextIcon />)}
    </>
  );
}

/** The activity's own column: its name over the part that scrolls. `WorkReview` fills it through `target`. */
export function ActivitySide({ target, end }: { target: (element: HTMLElement | null) => void; end?: ReactNode }) {
  const t = useTranslations('hardcodedUi.reviewWork');
  return (
    <section aria-label={t('history')} data-testid="review-activity" className="flex h-full min-h-0 min-w-0 flex-col">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b ps-4 pe-2">
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium">{t('history')}</h2>
        {end}
      </header>
      <FadedScrollArea rootClassName="min-h-0 flex-1" className="px-4 py-3">
        <div ref={target} />
      </FadedScrollArea>
    </section>
  );
}
