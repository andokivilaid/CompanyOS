'use client';

/**
 * The choices an agent offered with its change (`outcome.options`, at most
 * three), in a tray docked on the action pill: numbered rows with a key cap,
 * the recommended one tagged. Keys 1 to 3 pick a row while the pane is open. A merge choice runs the
 * real Merge; any other sends the label to the agent as Ask for changes.
 * Choices never run on their own.
 */

import { useTranslations } from '../../i18n';
import { cn } from '../../internal/lib/utils';
import { Kbd } from '../../primitives/kbd';

/**
 * A key cap after a text action: the key that does the same from the pane.
 * The key is drawn from `data-key` (CSS content), so it is not part of the
 * control's name: the control says its key in `aria-keyshortcuts`.
 */
export function KeyCap({ children, className }: { children: string | number; className?: string }) {
  return (
    <Kbd
      aria-hidden
      data-key={String(children)}
      className={cn('bg-muted font-normal tabular-nums before:content-[attr(data-key)]', className)}
    />
  );
}

export interface ReviewChoicesProps {
  choices: { label: string; recommended: boolean }[];
  onChoose: (index: number) => void;
  disabled?: boolean;
}

export function ReviewChoices({ choices, onChoose, disabled = false }: ReviewChoicesProps) {
  const t = useTranslations('hardcodedUi.reviewV2.choices');
  if (choices.length === 0) return null;
  // A tray docked on the action pill: the choices sit where the decision is
  // made, and the pill keeps one width whether a change offers choices or not.
  return (
    <section
      data-pane-part="choices"
      aria-label={t('title')}
      className="bg-popover pointer-events-auto w-full max-w-md overflow-hidden rounded-xl border p-1 shadow-lg"
    >
      <h2 className="text-muted-foreground px-2.5 pt-1.5 pb-1 text-xs">{t('title')}</h2>
      <ol>
        {choices.map((choice, index) => (
          <li key={`${index}-${choice.label}`}>
            <button
              type="button"
              data-testid="review-choice"
              disabled={disabled}
              aria-keyshortcuts={String(index + 1)}
              onClick={() => onChoose(index)}
              className={cn(
                'hover:bg-hover focus-visible:bg-hover duration-fast flex h-9 w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-sm transition-colors outline-none select-none',
                'disabled:cursor-default disabled:hover:bg-transparent',
              )}
            >
              <KeyCap className="shrink-0">{index + 1}</KeyCap>
              <span className="text-foreground min-w-0 flex-1 truncate">{choice.label}</span>
              {choice.recommended ? (
                <span className="text-kortix-blue bg-kortix-blue/10 shrink-0 rounded-md px-1.5 py-0.5 text-xs">
                  {t('recommended')}
                </span>
              ) : null}
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}
