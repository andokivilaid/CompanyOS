'use client';

import { humanizeReviewActionPath } from '@kortix/sdk';
import type { ApprovalNotice, ApprovalNoticeState } from '@kortix/shared';
import { CheckCircleIcon, ClockIcon, ProhibitIcon, WarningCircleIcon, XCircleIcon, type Icon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { STATUS_TEXT, type StatusTone } from '../../primitives/status';

/** Green only for a call that ran: an approval alone is not a result. A person's "no" is orange, as in Review. */
const GLYPH: Record<ApprovalNoticeState, { icon: Icon; tone: StatusTone }> = {
  approved: { icon: ClockIcon, tone: 'neutral' },
  denied: { icon: ProhibitIcon, tone: 'warning' },
  succeeded: { icon: CheckCircleIcon, tone: 'success' },
  failed: { icon: XCircleIcon, tone: 'destructive' },
  unknown: { icon: WarningCircleIcon, tone: 'warning' },
  not_run: { icon: WarningCircleIcon, tone: 'warning' },
};

/**
 * What became of an approval, as one status row. The API delivers it as a
 * prompt with the call's arguments and the app's raw answer: those are for the
 * agent. Nobody typed it, so it is never a bubble.
 *
 *   (x) (Gmail) Create Filter  Failed
 *       The connected account doesn't have permission to do this.
 */
export function ApprovalNoticeRow({ notice, className }: { notice: ApprovalNotice; className?: string }) {
  const t = useTranslations('approvalNotice');
  const { icon: Glyph, tone } = GLYPH[notice.state];
  const why = notice.reason ? t(`reason.${notice.reason}`) : notice.state === 'unknown' ? t('checkFirst') : notice.message;
  return (
    <div data-testid="approval-notice" data-approval-state={notice.state} className={cn('flex min-w-0 items-start gap-2 text-sm', className)}>
      <Glyph aria-hidden weight={notice.state === 'denied' ? 'regular' : 'fill'} className={cn('mt-0.5 size-4 shrink-0', STATUS_TEXT[tone])} />
      <div className="text-muted-foreground flex min-w-0 flex-col gap-0.5 wrap-anywhere">
        <p>
          <span className="text-foreground mr-2">{humanizeReviewActionPath(notice.action)}</span>
          {t(`state.${notice.state}`)}
        </p>
        {why && <p className="text-pretty">{why}</p>}
        {notice.note && (
          <p data-replay-content="" className="text-foreground whitespace-pre-wrap">
            {notice.note}
          </p>
        )}
      </div>
    </div>
  );
}
