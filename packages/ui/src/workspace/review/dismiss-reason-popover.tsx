'use client';

/**
 * "Why didn't this need you?" on a change's Dismiss: four optional reason
 * chips and an optional note. Enter dismisses at once, with no reason when
 * none is picked: the question never stands between a person and Dismiss.
 * The reason is stored with the close (`closeChangeRequest` input) and feeds
 * the rule suggestions.
 */

import { useRef, useState } from 'react';
import { CheckIcon as Check } from '@phosphor-icons/react';
import type { ChangeRequestDismissInput } from '@kortix/sdk';
import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Input } from '../../primitives/input';
import { Popover, PopoverAnchor, PopoverContent } from '../../primitives/popover';
import { KeyCap } from './review-composer';
import { DISMISS_REASONS, type DismissReason } from './review-v2';

export interface DismissReasonPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDismiss: (input: ChangeRequestDismissInput) => void;
  /** The element the popover opens from (the pane's ⋯ button). */
  children: React.ReactNode;
  /** Where focus goes when the popover closes without a dismiss (Esc, a click outside). */
  returnFocus?: () => void;
}

export function DismissReasonPopover({
  open,
  onOpenChange,
  onDismiss,
  children,
  returnFocus,
}: DismissReasonPopoverProps) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor asChild>{children}</PopoverAnchor>
      <PopoverContent
        align="end"
        className="w-80"
        onCloseAutoFocus={(event) => {
          if (!returnFocus) return;
          event.preventDefault();
          returnFocus();
        }}
      >
        {open ? <DismissReasonForm onDismiss={onDismiss} /> : null}
      </PopoverContent>
    </Popover>
  );
}

/** The popover's body, apart so a test renders it without a floating layer. */
export function DismissReasonForm({ onDismiss }: { onDismiss: (input: ChangeRequestDismissInput) => void }) {
  const t = useTranslations('hardcodedUi.reviewV2.dismiss');
  const [reason, setReason] = useState<DismissReason | null>(null);
  const [note, setNote] = useState('');
  const noteRef = useRef<HTMLInputElement>(null);
  const submit = () => {
    const trimmed = note.trim().slice(0, 500);
    onDismiss({
      ...(reason ? { reason } : {}),
      ...(trimmed ? { note: trimmed } : {}),
    });
  };
  return (
    <div
      data-testid="dismiss-reasons"
      className="space-y-3"
      onKeyDown={(e) => {
        // The popover closes on Esc; marked handled so the pane stays open.
        if (e.key === 'Escape') e.preventDefault();
        if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
        // Enter on a chip toggles that chip; anywhere else it dismisses.
        if (e.target instanceof HTMLElement && e.target.closest('button')) return;
        e.preventDefault();
        submit();
      }}
    >
      <p className="text-foreground text-sm font-medium">{t('title')}</p>
      <div role="group" aria-label={t('title')} className="flex flex-wrap gap-1.5">
        {DISMISS_REASONS.map((value) => (
          <Button
            key={value}
            type="button"
            size="xs"
            variant="secondary"
            aria-pressed={reason === value}
            data-reason={value}
            onClick={(e) => {
              setReason((current) => (current === value ? null : value));
              // A pointer pick hands the keyboard back to the note, where Enter dismisses.
              if (e.detail > 0) noteRef.current?.focus();
            }}
            className={reason === value ? 'text-foreground' : 'text-muted-foreground'}
          >
            {reason === value ? <Check weight="bold" aria-hidden /> : null}
            {t(`reason.${value}`)}
          </Button>
        ))}
      </div>
      <Input
        ref={noteRef}
        autoFocus
        value={note}
        maxLength={500}
        onChange={(e) => setNote(e.target.value)}
        placeholder={t('note')}
        aria-label={t('note')}
      />
      <div className="flex justify-end">
        <Button type="button" data-testid="dismiss-confirm" aria-keyshortcuts="Enter" onClick={submit}>
          {t('confirm')}
          <KeyCap className="bg-background/20 text-current">↵</KeyCap>
        </Button>
      </div>
    </div>
  );
}
