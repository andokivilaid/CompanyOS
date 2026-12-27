'use client';

import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  getRuntimeTrigger,
  getSchedulingState,
  resumeScheduling,
  setTriggerPauseExempt,
  type ScheduledTriggerRef,
} from '../core/rest/projects-client';
import {
  pausedScheduledTriggers,
  schedulingPauseNotice,
  type ScheduledTriggerCall,
  type SchedulingPauseNotice,
  type SchedulingPauseNoticeRow,
} from '../core/turns/tools/scheduled-triggers';
import { contract } from './query-contracts';
import { qk } from './query-keys';

/**
 * Whether the workspace pauses its triggers (the account's Pause all triggers
 * and the project's own pause), with the caller's rights to resume each and to
 * let one schedule run anyway. The paused notice under a tool call reads it
 * live, so a resume anywhere settles every notice.
 */
export function useSchedulingState(projectId: string | null | undefined) {
  return useQuery({
    queryKey: qk.project.schedulingState(projectId ?? ''),
    queryFn: () => getSchedulingState(projectId as string),
    enabled: !!projectId,
    ...contract('volatile'),
  });
}

/** A resume or an exemption changes what every trigger list shows: refresh them with the state. */
function useInvalidateScheduling(projectId: string) {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: qk.project.schedulingState(projectId) }),
      queryClient.invalidateQueries({ queryKey: qk.project.triggers(projectId) }),
      queryClient.invalidateQueries({ queryKey: qk.project.unifiedTriggers(projectId) }),
      queryClient.invalidateQueries({ queryKey: qk.project.reminders(projectId) }),
    ]);
}

/**
 * Turn off the switches named `true` — see `resumeScheduling`. Resolves to the
 * state after, and writes it under `schedulingState` at once: every paused
 * card reads it live, so each one hides now, not after the refetch.
 */
export function useResumeScheduling(projectId: string) {
  const queryClient = useQueryClient();
  const invalidate = useInvalidateScheduling(projectId);
  return useMutation({
    mutationFn: (switches: { account: boolean; project: boolean }) => resumeScheduling(projectId, switches),
    onSuccess: (state: Awaited<ReturnType<typeof resumeScheduling>>) => {
      queryClient.setQueryData(qk.project.schedulingState(projectId), state);
      return invalidate();
    },
  });
}

/** "Run just this one", or take it back — see `setTriggerPauseExempt`. */
export function useTriggerPauseExempt(projectId: string) {
  const invalidate = useInvalidateScheduling(projectId);
  return useMutation({
    mutationFn: (args: { ref: ScheduledTriggerRef; exempt: boolean }) => setTriggerPauseExempt(projectId, args.ref, args.exempt),
    onSuccess: invalidate,
  });
}

/**
 * The paused card under one tool call (`schedulingPauseNotice`), from the
 * rows the call armed (`toolCallScheduledTriggers`). Reads nothing for a call
 * that reported no held row. Otherwise it reads the live state, then, while
 * paused, each held row by itself (`getRuntimeTrigger`, one query per row
 * under `unifiedTriggers`, so a resume, an exemption or any trigger change
 * refreshes it) for its `pause_exempt`, `enabled`, source and existence. A
 * row read as gone draws nothing; a read pending or failed draws nothing.
 * `exemptIds`: rows this viewer exempted, before the rows read back.
 */
export function useSchedulingPauseNotice(
  projectId: string | null | undefined,
  triggers: readonly ScheduledTriggerCall[],
  exemptIds?: ReadonlySet<string>,
): SchedulingPauseNotice {
  const held = pausedScheduledTriggers(triggers);
  const live = useSchedulingState(held.length > 0 ? projectId : null);
  const liveState = live.isError ? undefined : live.data;
  const reads = useQueries({
    queries: held.map((trigger) => ({
      queryKey: qk.project.scheduledTrigger(projectId ?? '', trigger.id),
      queryFn: () => getRuntimeTrigger(projectId as string, trigger.id),
      enabled: !!projectId && liveState?.paused === true,
      ...contract('inventory'),
    })),
  });
  const settled = reads.every((read) => !read.isError && read.data !== undefined);
  const rows: SchedulingPauseNoticeRow[] | undefined = settled
    ? reads.flatMap((read) => (read.data ? [read.data] : []))
    : undefined;
  return schedulingPauseNotice({ triggers, live: liveState, rows, exemptIds });
}
