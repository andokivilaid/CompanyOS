import { describe, expect, test } from 'bun:test';
import type { SchedulingState, ToolCallBlock } from '@kortix/sdk';

import { callHeldByPause, hasHeldSchedule, pauseAskKey, pauseBodyKey, pausedTriggersOfCall } from './scheduling-pause';
import { standaloneCallIdsFor } from './turn-body';

const PAUSED: SchedulingState = {
  paused: true,
  account_paused: true,
  project_paused: false,
  exempt: false,
  can_resume_account: true,
  can_resume_project: false,
  can_exempt: true,
};
const SESSION = '0f8b6a52-3c1d-4e8a-9b7f-2a6c5d4e3f21';

const schedules = (callId: string, scheduling: unknown, action = 'follow_up'): ToolCallBlock =>
  ({
    id: `b-${callId}`,
    type: 'tool_call',
    call_id: callId,
    name: 'kortix_schedules',
    kind: 'other',
    input: { action },
    status: 'complete',
    result: {
      is_error: false,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: true,
            tool: 'kortix_schedules',
            action,
            card: { title: 'Follow-up set', status: 'needs_you' },
            data: { id: 'reminder.0123456789ab', scheduling, trigger_ref: { kind: 'reminder', id: 'reminder.0123456789ab', session_id: SESSION } },
          }),
        },
      ],
    },
  }) as unknown as ToolCallBlock;

describe('pausedTriggersOfCall: the call decides, never the prompt', () => {
  test('a follow-up stored while paused names its loop and session', () => {
    expect(pausedTriggersOfCall(schedules('c1', PAUSED))).toEqual([
      { kind: 'reminder', id: 'reminder.0123456789ab', sessionId: SESSION, scheduling: PAUSED },
    ]);
  });

  test('no notice for a schedule that fires or one already exempt', () => {
    expect(pausedTriggersOfCall(schedules('c1', { ...PAUSED, paused: false, account_paused: false }))).toEqual([]);
    expect(pausedTriggersOfCall(schedules('c1', { ...PAUSED, paused: false, exempt: true }))).toEqual([]);
  });

  test('a reported or unreported held row: the call stands alone only while the project pauses now', () => {
    const old = schedules('c1', undefined);
    expect(pausedTriggersOfCall(old).map((trigger) => trigger.scheduling)).toEqual([null]);
    expect(hasHeldSchedule([old])).toBe(true);
    expect(callHeldByPause(old, true)).toBe(true);
    expect(callHeldByPause(old, false)).toBe(false);
    expect([...standaloneCallIdsFor([], undefined, [old], true)]).toEqual(['c1']);
    expect([...standaloneCallIdsFor([], undefined, [old], false)]).toEqual([]);
    // Reported held, but triggers resumed since: back in its burst.
    expect(callHeldByPause(schedules('c2', PAUSED), false)).toBe(false);
    expect(callHeldByPause(schedules('c2', PAUSED), true)).toBe(true);
  });

  test('a list call arms nothing', () => {
    expect(pausedTriggersOfCall(schedules('c1', PAUSED, 'list'))).toEqual([]);
  });
});

describe('the copy the row picks, as web picks it', () => {
  const loop = { kind: 'reminder' as const, id: 'reminder.0123456789ab', scheduling: PAUSED };
  const runtime = { kind: 'runtime' as const, id: 'trigger.0123456789ab', scheduling: PAUSED };
  const notice = (pending: (typeof loop | typeof runtime)[], account = true) => ({
    kind: 'paused' as const,
    pending,
    resume: { account, project: !account },
    canResume: false,
    canExempt: false,
  });

  test('one loop, one trigger, several rows', () => {
    expect(pauseBodyKey(notice([loop]))).toBe('bodyReminder');
    expect(pauseBodyKey(notice([runtime]))).toBe('bodyTrigger');
    expect(pauseBodyKey(notice([loop, runtime]))).toBe('bodyMany');
  });

  test('the account switch names an owner or admin; the project switch alone, anyone who manages it', () => {
    expect(pauseAskKey(notice([loop], true))).toBe('askOwner');
    expect(pauseAskKey(notice([loop], false))).toBe('askManager');
  });
});

describe('standaloneCallIdsFor: the notice stays in the transcript, not in a burst', () => {
  test('a call that armed a paused schedule is its own row; one that fires is not', () => {
    const calls = [schedules('paused', PAUSED), schedules('fires', { ...PAUSED, paused: false, account_paused: false })];
    expect([...standaloneCallIdsFor([], undefined, calls, true)]).toEqual(['paused']);
    // Resumed since: nothing stands alone.
    expect([...standaloneCallIdsFor([], undefined, calls, false)]).toEqual([]);
  });
});
