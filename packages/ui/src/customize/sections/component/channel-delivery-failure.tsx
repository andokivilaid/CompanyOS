'use client';

/**
 * A channel's open failure streak, where the channel is shown: an email inbox
 * row, a channel hero, a channel row. A red dot reports the state; the words
 * say how many messages failed, when the last one did, and why ("3 emails
 * failed, the last 5m ago · No model is configured…"). A failed message starts
 * no session. Nothing renders while delivery works: a closed streak is not
 * news (apps/api/src/channels/core/delivery-health.ts).
 */
import type { ChannelDeliveryOutcome } from '@kortix/sdk';

import { useLocale, useTranslations } from '../../../i18n';
import { relativeTime } from '../../../internal/lib/relative-time';
import { StatusDot } from '../../../primitives/status';

export function ChannelDeliveryFailure({
  outcome,
  unit,
  subject,
  layout = 'inline',
}: {
  outcome: ChannelDeliveryOutcome | null | undefined;
  /** What the channel receives: `email` for an inbox, `message` for a chat app. */
  unit: 'email' | 'message';
  /** Which install failed, when the surface shows several (an inbox address). */
  subject?: string | null;
  /**
   * `inline`: one truncated line, for a meta line (`InlineMeta`); the full text
   * is its title. `hero`: the summary, then the reason on its own wrapping
   * line, for a hero's status column.
   */
  layout?: 'inline' | 'hero';
}) {
  const t = useTranslations('connectorPages');
  const locale = useLocale();
  if (!outcome?.failing_since) return null;
  const summary = t(unit === 'email' ? 'deliveryEmailFailed' : 'deliveryMessageFailed', {
    count: Math.max(1, outcome.failure_count),
    time: relativeTime(outcome.last_failure_at ?? outcome.failing_since, locale),
  });
  const reason = outcome.last_failure_message?.trim() || null;
  const head = subject ? `${subject} · ${summary}` : summary;

  if (layout === 'hero') {
    // The summary may wrap in a narrow hero column: the dot keeps to its first line.
    const detail = [subject, reason].filter(Boolean).join(' · ');
    return (
      <div data-slot="channel-delivery-failure" className="flex min-w-0 flex-col gap-0.5">
        <span className="flex min-w-0 items-start gap-2">
          <span className="flex h-lh shrink-0 items-center">
            <StatusDot tone="destructive" />
          </span>
          <span className="min-w-0 font-medium text-pretty">{summary}</span>
        </span>
        {/* Indented by the dot and its gap, so the detail lines up under the words. */}
        {detail ? <span className="text-muted-foreground ps-4 text-pretty break-words">{detail}</span> : null}
      </div>
    );
  }

  const text = reason ? `${head} · ${reason}` : head;
  return (
    <span data-slot="channel-delivery-failure" className="inline-flex min-w-0 items-center gap-1.5">
      <StatusDot tone="destructive" className="size-1.5" />
      <span className="min-w-0 truncate" title={text}>
        {text}
      </span>
    </span>
  );
}
