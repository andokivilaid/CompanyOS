'use client';

import type { Bot } from '@kortix/sdk';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { StatusDot, type StatusTone } from '../../primitives/status';
import { botRowPreview, botRowSignal, type BotRowSignal } from './bot-nav-model';

/**
 * The second line of a Bot's sidebar row: the last message of the caller's
 * chat ("You: " before the caller's own), else the Bot's description, else
 * null (the row then shows the name alone, centred in the same row height).
 */
export function useBotRowPreview(bot: Pick<Bot, 'description'> & { last_message?: Bot['last_message'] }): string | null {
  const t = useTranslations('bots.nav');
  return botRowPreview(bot, (text) => t('you', { text }));
}

/**
 * A Bot's live state as a dot: green while a run works, orange while an item
 * waits for a person. Idle and archived draw nothing: a resting state is not
 * news, and the archived group already says so.
 */
export function BotStatusDot({ status, className }: { status: Bot['status']; className?: string }) {
  const t = useTranslations('botPage');
  if (status === 'working') {
    return (
      <span role="img" aria-label={t('status.working')} className={className}>
        <StatusDot tone="success" />
      </span>
    );
  }
  if (status === 'waiting') {
    return (
      <span role="img" aria-label={t('status.waiting')} className={className}>
        <StatusDot tone="warning" />
      </span>
    );
  }
  return null;
}

/**
 * How each row signal draws. The three differ in shape, not only in hue:
 * a dot inside a soft halo (the caller must act), a plain dot (a result is
 * ready), a hollow ring (work goes on). A new signal is one entry here and one
 * in `BOT_ROW_SIGNALS`.
 */
const SIGNAL_MARK: Record<BotRowSignal, { tone: StatusTone; shape: 'halo' | 'dot' | 'ring' }> = {
  needs_you: { tone: 'warning', shape: 'halo' },
  unread: { tone: 'info', shape: 'dot' },
  working: { tone: 'success', shape: 'ring' },
};

/** The tone alone, for a host that draws every signal as one plain dot beside its words (`agents-section.tsx`). */
export const BOT_SIGNAL_TONE: Record<BotRowSignal, StatusTone> = {
  needs_you: SIGNAL_MARK.needs_you.tone,
  unread: SIGNAL_MARK.unread.tone,
  working: SIGNAL_MARK.working.tone,
};

/** The halo of the `halo` shape: the tone at low strength, outside the dot, so the row keeps its height. */
const SIGNAL_HALO: Record<StatusTone, string> = {
  success: 'ring-kortix-green/25',
  warning: 'ring-kortix-orange/25',
  destructive: 'ring-kortix-red/25',
  info: 'ring-kortix-blue/25',
  neutral: 'ring-border',
};

/** One row signal as a mark in a fixed 16px slot, so rows line up whatever they report. */
export function BotSignalMark({ signal, label, className }: { signal: BotRowSignal; label: string; className?: string }) {
  const { tone, shape } = SIGNAL_MARK[signal];
  return (
    <span role="img" aria-label={label} data-signal={signal} className={cn('flex size-4 shrink-0 items-center justify-center', className)}>
      <StatusDot tone={tone} hollow={shape === 'ring'} className={cn(shape !== 'ring' && 'size-1.5', shape === 'halo' && cn('ring-[3px]', SIGNAL_HALO[tone]))} />
    </span>
  );
}

/**
 * The trailing lane of a Bot row: the one signal `botRowSignal` picks (the
 * caller must act, else a result is ready, else work goes on), else nothing.
 * Never a count: Review counts the workspace inbox.
 */
export function BotRowState({ bot }: { projectId?: string; bot: Bot }) {
  const t = useTranslations('bots.nav');
  const tPage = useTranslations('botPage');
  const signal = botRowSignal(bot);
  if (!signal) return null;
  const label = signal === 'needs_you' ? tPage('status.waiting') : t(signal);
  return <BotSignalMark signal={signal} label={label} />;
}

/** The status word for the header: null while idle. */
export function useBotStatusLabel(status: Bot['status']): string | null {
  const t = useTranslations('botPage');
  if (status === 'working') return t('status.working');
  if (status === 'waiting') return t('status.waiting');
  if (status === 'archived') return t('status.archived');
  return null;
}
