/**
 * The paused-scheduling card's rule lives in the SDK (`schedulingPauseNotice`,
 * `@kortix/sdk`), so web and mobile draw it the same way. This module keeps
 * the transcript's one question about it.
 */
import { useMemo } from 'react';
import {
  pausedScheduledTriggers,
  toolCallScheduledTriggers,
  type ScheduledTriggerCall,
  type SessionLogBlock,
  type SessionLogTurnWorkSplit,
} from '@kortix/sdk';
import { useSchedulingState } from '@kortix/sdk/react';

import { useSessionConnectRequests } from '../prompts/session-connect-card';

export { schedulingPauseNotice, type SchedulingPauseNotice } from '@kortix/sdk';

/**
 * The call armed a schedule a pause may hold, and the project pauses its
 * triggers now (`schedulingPaused`, from `useLiveSchedulingPaused`): the
 * transcript keeps that call out of its burst, so the card under it stays in
 * view. Once triggers resume, the call goes back into its burst.
 */
export function callArmedWhilePaused(triggers: readonly ScheduledTriggerCall[], schedulingPaused = false): boolean {
  return schedulingPaused && pausedScheduledTriggers(triggers).length > 0;
}

/**
 * Whether the session's project pauses its triggers now. Reads the live state
 * only when a call in `blocks` armed a row a pause may hold, and only in a
 * session that can act on it (the connect-requests context names the
 * project); otherwise false, with no request.
 */
export function useLiveSchedulingPaused(blocks: readonly SessionLogBlock[]): boolean {
  const projectId = useSessionConnectRequests()?.projectId ?? null;
  const mayHold = useMemo(
    () => blocks.some((block) => block.type === 'tool_call' && pausedScheduledTriggers(toolCallScheduledTriggers(block)).length > 0),
    [blocks],
  );
  const live = useSchedulingState(mayHold ? projectId : null);
  return live.data?.paused === true;
}

/**
 * The settled-turn fold without the calls whose paused alert may still show.
 * Such a call is standalone only while its alert can show (`callArmedWhilePaused`),
 * so a standalone call that armed a schedule stays open under "Worked for": the
 * person must reach Resume and "Run just this one". `null` when nothing is left to fold.
 */
export function keepPauseCardsOpen(split: SessionLogTurnWorkSplit | null): SessionLogTurnWorkSplit | null {
  if (!split) return null;
  const open: typeof split.work = [];
  const work: typeof split.work = [];
  for (const segment of split.work) {
    if (segment.kind === 'standalone' && pausedScheduledTriggers(toolCallScheduledTriggers(segment.block)).length > 0) {
      open.push(segment);
    } else {
      work.push(segment);
    }
  }
  if (open.length === 0) return split;
  return work.length > 0 ? { work, hoisted: [...split.hoisted, ...open], final: split.final } : null;
}
