'use client';

import type { ChangeRequest } from '@kortix/sdk';
import { ArrowUUpLeftIcon, GitMergeIcon, GitPullRequestIcon, type Icon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { cn } from '../lib/utils';
import { STATUS_TEXT, type StatusTone } from '../../primitives/status';
import { changeRequestOutcome, type ChangeRequestOutcome } from '../lib/change-request-outcome';

/** A held request is open: it waits for a person. */
const STATE: Record<ChangeRequestOutcome['kind'], { translationKey: 'open' | 'checking' | 'merged' | 'reverted' | 'closed'; icon: Icon; tone: StatusTone }> = {
  open: { translationKey: 'open', icon: GitPullRequestIcon, tone: 'info' },
  held: { translationKey: 'open', icon: GitPullRequestIcon, tone: 'info' },
  checking: { translationKey: 'checking', icon: GitPullRequestIcon, tone: 'info' },
  merged: { translationKey: 'merged', icon: GitMergeIcon, tone: 'success' },
  reverted: { translationKey: 'reverted', icon: ArrowUUpLeftIcon, tone: 'warning' },
  closed: { translationKey: 'closed', icon: GitPullRequestIcon, tone: 'neutral' },
};

/** The word for what happened to a change request. */
export function useChangeRequestState(cr: ChangeRequest): string {
  return useTranslations('markdownChangeRequestLinks')(STATE[changeRequestOutcome(cr).kind].translationKey);
}

/** What happened to a change request, as its icon: blue while open, green once merged, orange when undone, grey when dismissed. */
export function ChangeRequestGlyph({ cr, className }: { cr: ChangeRequest; className?: string }) {
  const { icon: Glyph, tone } = STATE[changeRequestOutcome(cr).kind];
  return <Glyph aria-hidden className={cn('size-4 shrink-0', STATUS_TEXT[tone], className)} />;
}
