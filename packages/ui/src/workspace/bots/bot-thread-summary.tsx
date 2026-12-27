'use client';

import { XCircleIcon } from '@phosphor-icons/react';

import { cn } from '../../lib/utils';
import { STATUS_TEXT } from '../../primitives/status';
import { markdownToPlainText } from '../spaces/space-timeline';

/** A platform notice: one quiet centred line across the column, never a bubble. */
export function NoticeRow({ text, className }: { text: string; className?: string }) {
  return <p className={cn('text-muted-foreground w-full self-stretch px-6 text-center text-xs text-pretty', className)}>{markdownToPlainText(text)}</p>;
}

/** A notice that is why a thread has no answer: where the answer would stand, behind the failure glyph. */
export function FailureNoticeRow({ text, className }: { text: string; className?: string }) {
  return (
    <p className={cn('text-muted-foreground flex max-w-[80%] min-w-0 items-start gap-1.5 px-1 text-xs text-pretty', className)}>
      <XCircleIcon aria-hidden className={cn('mt-px size-3.5 shrink-0', STATUS_TEXT.destructive)} />
      <span className="min-w-0">{markdownToPlainText(text)}</span>
    </p>
  );
}
