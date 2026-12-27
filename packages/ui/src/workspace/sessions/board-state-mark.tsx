'use client';

import type { SessionBoardState } from '@kortix/sdk';
import {
  CheckCircleIcon,
  CircleDashedIcon,
  PauseCircleIcon,
  StopCircleIcon,
  WarningCircleIcon,
  XCircleIcon,
} from '@phosphor-icons/react';
import type { ComponentType } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { StatusDot, STATUS_TEXT, type StatusTone } from '../../primitives/status';

/**
 * One hue per state (color.md, D5): working is live (green), needs input asks
 * for attention (orange), completed succeeded (green), failed broke (red);
 * idle and stopped carry no hue. The word beside the dot says the state, so
 * the color is never the only carrier.
 */
export const BOARD_STATE_TONE: Record<SessionBoardState, StatusTone> = {
  working: 'success',
  needs_input: 'warning',
  idle: 'neutral',
  completed: 'success',
  failed: 'destructive',
  stopped: 'neutral',
};

const BOARD_STATE_ICON: Record<SessionBoardState, ComponentType<{ className?: string }>> = {
  working: CircleDashedIcon,
  needs_input: WarningCircleIcon,
  idle: PauseCircleIcon,
  completed: CheckCircleIcon,
  failed: XCircleIcon,
  stopped: StopCircleIcon,
};

/** Compact semantic icon for state selects and filters (working uses the live pulsing dot). */
export function BoardStateGlyph({
  state,
  className,
}: {
  state: SessionBoardState;
  className?: string;
}) {
  if (state === 'working') {
    return (
      <span className={cn('inline-flex size-4 shrink-0 items-center justify-center', className)}>
        <StatusDot tone="success" pulse className="motion-reduce:animate-none" />
      </span>
    );
  }
  const Icon = BOARD_STATE_ICON[state];
  return <Icon className={cn('size-4 shrink-0', STATUS_TEXT[BOARD_STATE_TONE[state]], className)} />;
}

/** The state dot and its word. A working dot pulses: it is the one state that changes while you watch. */
export function BoardStateMark({
  state,
  showLabel = true,
  className,
}: {
  state: SessionBoardState;
  showLabel?: boolean;
  className?: string;
}) {
  const t = useTranslations('multiAgent.board.state');
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1.5', className)} data-board-state={state}>
      <StatusDot tone={BOARD_STATE_TONE[state]} pulse={state === 'working'} className="motion-reduce:animate-none" />
      <span className={cn(showLabel ? 'text-muted-foreground text-xs' : 'sr-only')}>{t(state)}</span>
    </span>
  );
}
