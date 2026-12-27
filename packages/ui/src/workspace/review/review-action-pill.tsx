'use client';

/**
 * The one place a review page acts from: a floating pill at the bottom centre
 * with the item's one verb ("Merge it", "Fix conflicts", "Open session") and
 * its quiet icon actions (Reply, Dismiss), between ‹ › to the item before and
 * after. Reply grows the pill in place into the chat input; × folds it back. The page scrolls under a fade.
 */

import {
  CaretLeftIcon as CaretLeft,
  CaretRightIcon as CaretRight,
  ChatCircleIcon as ChatCircle,
} from '@phosphor-icons/react';
import { useTranslations } from '../../i18n';
import { RAISED_SURFACE_CLASS } from '../../lib/raised-surface';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { Hint } from '../../primitives/hint';
import { SessionDotMatrix } from '../../primitives/dot-matrix/session-dot-matrix';
import Loading from '../../primitives/loading';

export interface PillPrimary {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  loading?: boolean;
  /** Says why it is disabled, on hover. */
  hint?: string;
  /** The pane key that does the same (`M` for Merge). */
  keyshortcuts?: string;
  /** `warning`: the verb fixes a problem (Fix conflicts), filled orange. */
  tone?: 'warning';
  /**
   * The verb hands work to an agent session: while `loading`, it shows that
   * session's dot matrix instead of a spinner.
   */
  session?: { id?: string | null };
}

export function ReviewActionPill({
  primary,
  onReply,
  dismiss,
  extra,
  end,
  composer,
  replying,
  onPrev,
  onNext,
  tray,
  outcome,
  docked = false,
}: {
  docked?: boolean;
  /** What was decided, where the verbs were: "Version approved." Shown when no verb is left. */
  outcome?: React.ReactNode;
  /** Docked above the pill while it is closed: the agent's choices. */
  tray?: React.ReactNode;
  /** The item before and after this one. Absent: that arrow is disabled. Both absent: no arrows. */
  onPrev?: () => void;
  onNext?: () => void;
  primary?: PillPrimary | null;
  /** Reply: grow into the chat input. Absent: no reply on this item. */
  onReply?: () => void;
  /** The Dismiss control (an icon button, often inside its reason popover). */
  dismiss?: React.ReactNode;
  /** Another control after the verb, such as Revert on a merged change. */
  extra?: React.ReactNode;
  /** The item's ⋯, last in the pill. */
  end?: React.ReactNode;
  /** The chat input shown while replying. */
  composer?: React.ReactNode;
  replying: boolean;
}) {
  const t = useTranslations('hardcodedUi.reviewPage');
  const open = replying && composer;
  if (!open && !primary && !onReply && !dismiss && !extra && !end && !outcome && !onPrev && !onNext) return null;
  const arrows = Boolean(onPrev || onNext);
  const arrow = (side: 'prev' | 'next') => {
    const onClick = side === 'prev' ? onPrev : onNext;
    const label = t(side === 'prev' ? 'previous' : 'next');
    const Icon = side === 'prev' ? CaretLeft : CaretRight;
    // Each arrow is its own small button beside the pill (`icon-sm`).
    return (
      <Hint label={label} side="top">
        <Button
          variant="outline"
          size="icon-sm"
          data-testid={`pill-${side}`}
          aria-label={label}
          aria-keyshortcuts={side === 'prev' ? 'ArrowLeft' : 'ArrowRight'}
          disabled={!onClick}
          onClick={onClick}
          className={cn(RAISED_SURFACE_CLASS, 'text-muted-foreground hover:text-foreground hit-area-2 pointer-events-auto')}
        >
          <Icon className="size-3.5" />
        </Button>
      </Hint>
    );
  };
  const divider = <span aria-hidden className="bg-border mx-1 h-4 w-px" />;
  const primaryButton = primary ? (
    <Button
      data-testid="pill-primary"
      disabled={primary.disabled || primary.loading}
      aria-keyshortcuts={primary.keyshortcuts}
      onClick={primary.onClick}
      data-tone={primary.tone}
      className={
        // A tint, not a fill: orange ink on a light orange wash reads in both themes.
        primary.tone === 'warning'
          ? 'bg-kortix-orange/15 text-kortix-orange hover:bg-kortix-orange/25 font-medium'
          : undefined
      }
    >
      {!primary.loading ? null : primary.session ? (
        <SessionDotMatrix size={14} sessionId={primary.session.id ?? undefined} className="shrink-0" />
      ) : (
        <Loading className="size-3.5 shrink-0" />
      )}
      {primary.label}
    </Button>
  ) : null;
  return (
    <div data-pane-part="pill" className="@container pointer-events-none sticky bottom-0 z-10 mt-auto">
      {!docked && (
        <div
          aria-hidden
          className="from-background via-background/90 absolute inset-x-0 -top-10 bottom-0 bg-linear-to-t to-transparent"
        />
      )}
      <div className="relative flex flex-col items-center gap-2 px-6 pt-2 pb-5">
        {!open && tray ? tray : null}
        {open ? (
          <div data-testid="pill-composer" className="pointer-events-auto relative w-full max-w-xl">
            {composer}
          </div>
        ) : (
          <div className="flex items-center gap-2">
            {arrows ? arrow('prev') : null}
            {primary || onReply || dismiss || extra || end ? (
              <div
                data-testid="action-pill"
                className={cn(RAISED_SURFACE_CLASS, 'pointer-events-auto flex items-center gap-1 rounded-xl border p-1')}
              >
                {primary?.hint && primary.disabled ? (
                  <Hint label={primary.hint} side="top">
                    <span tabIndex={0} className="rounded-lg">
                      {primaryButton}
                    </span>
                  </Hint>
                ) : (
                  primaryButton
                )}
                {extra}
                {primary && (onReply || dismiss) ? divider : null}
                {onReply ? (
                  <Hint label={t('reply')} side="top">
                    <Button
                      variant="ghost"
                      data-testid="pill-reply"
                      aria-label={t('reply')}
                      aria-keyshortcuts="A"
                      onClick={onReply}
                      className="text-muted-foreground hover:text-foreground px-1.5 @xl:px-3"
                    >
                      <ChatCircle className="size-4 @xl:hidden" />
                      <span className="hidden @xl:inline">{t('reply')}</span>
                    </Button>
                  </Hint>
                ) : null}
                {dismiss}
                {end}
              </div>
            ) : outcome ? (
              <div
                data-testid="pill-outcome"
                className={cn(RAISED_SURFACE_CLASS, 'pointer-events-auto flex h-[37px] items-center gap-2 rounded-xl border px-3 text-sm')}
              >
                {outcome}
              </div>
            ) : null}
            {arrows ? arrow('next') : null}
          </div>
        )}
      </div>
    </div>
  );
}
