/**
 * The schedules a tool call armed while the workspace pauses its triggers.
 * Detection reads the call's result (`toolCallScheduledTriggers`, `@kortix/sdk`),
 * never the prompt. The card's rule is the SDK's (`schedulingPauseNotice`,
 * through `useSchedulingPauseNotice`), the same rule web draws by.
 * `SchedulingPauseRow` draws it; `standaloneCallIdsFor` keeps the call out of
 * a burst so the notice renders in the transcript.
 */
import {
  pausedScheduledTriggers,
  toolCallScheduledTriggers,
  type ScheduledTriggerCall,
  type SchedulingPauseNotice,
  type ToolCallBlock,
} from '@kortix/sdk';

/**
 * The rows a call armed that a pause may hold: reported held (`scheduling.paused`,
 * not exempt), or with no reported state (a daemon older than the card), which
 * the live state decides.
 */
export function pausedTriggersOfCall(call: Pick<ToolCallBlock, 'name' | 'input' | 'status' | 'result'>): ScheduledTriggerCall[] {
  return pausedScheduledTriggers(toolCallScheduledTriggers(call));
}

/**
 * The call stands out of its burst so its notice stays in view: it armed a
 * row a pause may hold, and the project pauses its triggers now
 * (`schedulingPaused`). Once triggers resume, it goes back. Same rule as web.
 */
export function callHeldByPause(call: Pick<ToolCallBlock, 'name' | 'input' | 'status' | 'result'>, schedulingPaused: boolean): boolean {
  return schedulingPaused && pausedTriggersOfCall(call).length > 0;
}

/** A call in `blocks` armed a row a pause may hold: only then the live state is worth a read. */
export function hasHeldSchedule(blocks: ReadonlyArray<{ type: string }>): boolean {
  return blocks.some((block) => block.type === 'tool_call' && pausedTriggersOfCall(block as ToolCallBlock).length > 0);
}

type Paused = Extract<SchedulingPauseNotice, { kind: 'paused' }>;

/** The sentence under the title, by kind and count, as web picks it. */
export function pauseBodyKey(notice: Paused): 'bodyMany' | 'bodyReminder' | 'bodyTrigger' {
  if (notice.pending.length > 1) return 'bodyMany';
  return notice.pending[0]?.kind === 'reminder' ? 'bodyReminder' : 'bodyTrigger';
}

/** Who can resume, for a viewer with no action: an owner or admin lifts the account switch; a manager the project's. */
export function pauseAskKey(notice: Paused): 'askOwner' | 'askManager' {
  return notice.resume.account ? 'askOwner' : 'askManager';
}
