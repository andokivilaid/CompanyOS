import { beforeEach, describe, expect, mock, test } from 'bun:test';

// Same harness as `./use-reminders.test.ts`: `useQuery`/`useMutation` return
// their config so the wiring can be asserted without a render tree.
let invalidated: unknown[][] = [];
let seeded: [unknown[], unknown][] = [];
// What each query key answers (`data`), and whether it failed (`isError`).
let answers: Record<string, { data?: unknown; isError?: boolean }> = {};
mock.module('@tanstack/react-query', () => ({
  useQuery: (config: Record<string, unknown>) => ({ ...config, ...(config.enabled ? answers[JSON.stringify(config.queryKey)] : {}) }),
  useQueries: ({ queries }: { queries: Record<string, unknown>[] }) =>
    queries.map((config) => ({ ...config, ...(config.enabled ? answers[JSON.stringify(config.queryKey)] : {}) })),
  useMutation: (config: Record<string, unknown>) => config,
  useQueryClient: () => ({
    invalidateQueries: (opts: { queryKey: unknown[] }) => {
      invalidated.push(opts.queryKey);
    },
    setQueryData: (key: unknown[], value: unknown) => {
      seeded.push([key, value]);
    },
  }),
}));

const { useSchedulingState, useResumeScheduling, useTriggerPauseExempt, useSchedulingPauseNotice } = await import('./use-scheduling-state');
const { qk } = await import('./query-keys');

beforeEach(() => {
  invalidated = [];
  seeded = [];
  answers = {};
});

describe('scheduling state hooks', () => {
  test('useSchedulingState reads the project scheduling key, disabled without a project', () => {
    const query = useSchedulingState('p1') as any;
    expect(query.queryKey).toEqual(qk.project.schedulingState('p1'));
    expect(query.enabled).toBe(true);
    expect((useSchedulingState(null) as any).enabled).toBe(false);
  });

  test('a resume refreshes the scheduling state and every trigger list', () => {
    (useResumeScheduling('p1') as any).onSuccess();
    expect(invalidated).toEqual([
      [...qk.project.schedulingState('p1')],
      [...qk.project.triggers('p1')],
      [...qk.project.unifiedTriggers('p1')],
      [...qk.project.reminders('p1')],
    ]);
  });

  test('a resume writes the state it read back at once, so every card hides before the refetch', () => {
    const after = { paused: false, account_paused: false, project_paused: false, can_resume_account: true, can_resume_project: true, can_exempt: false };
    (useResumeScheduling('p1') as any).onSuccess(after);
    expect(seeded).toEqual([[[...qk.project.schedulingState('p1')], after]]);
  });

  test('an exemption refreshes the same keys', () => {
    (useTriggerPauseExempt('p1') as any).onSuccess();
    expect(invalidated).toEqual([
      [...qk.project.schedulingState('p1')],
      [...qk.project.triggers('p1')],
      [...qk.project.unifiedTriggers('p1')],
      [...qk.project.reminders('p1')],
    ]);
  });
});

describe('useSchedulingPauseNotice', () => {
  const held = {
    kind: 'reminder' as const,
    id: 'reminder.0123456789ab',
    sessionId: 's1',
    scheduling: { paused: true, account_paused: true, project_paused: false, exempt: false, can_resume_account: false, can_resume_project: false, can_exempt: false },
  };
  const LIVE = { paused: true, account_paused: true, project_paused: false, can_resume_account: true, can_resume_project: true, can_exempt: true };
  const answer = (key: readonly unknown[], value: { data?: unknown; isError?: boolean }) => {
    answers[JSON.stringify(key)] = value;
  };

  const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, enabled: true, source: { type: 'schedule' }, ...extra });

  test('the live state and the stored row decide: paused, row there → the card', () => {
    answer(qk.project.schedulingState('p1'), { data: LIVE });
    answer(qk.project.scheduledTrigger('p1', held.id), { data: row(held.id) });
    expect(useSchedulingPauseNotice('p1', [held])).toMatchObject({ kind: 'paused', pending: [held], canResume: true, canExempt: true });
  });

  test('each held row is read by itself, under the unified-triggers key, so every trigger mutation refreshes it', () => {
    const key = qk.project.scheduledTrigger('p1', held.id);
    expect(key.slice(0, qk.project.unifiedTriggers('p1').length)).toEqual([...qk.project.unifiedTriggers('p1')]);
  });

  test('a call that reported no state (an older daemon): the live state and the stored row decide', () => {
    const unreported = { ...held, scheduling: null };
    answer(qk.project.schedulingState('p1'), { data: LIVE });
    answer(qk.project.scheduledTrigger('p1', held.id), { data: row(held.id) });
    expect(useSchedulingPauseNotice('p1', [unreported])).toMatchObject({ kind: 'paused', pending: [unreported] });
  });

  test('a failed live read, a failed row read, or a row still loading draws nothing', () => {
    answer(qk.project.schedulingState('p1'), { data: LIVE, isError: true });
    answer(qk.project.scheduledTrigger('p1', held.id), { data: row(held.id) });
    expect(useSchedulingPauseNotice('p1', [held])).toEqual({ kind: 'hidden' });
    answer(qk.project.schedulingState('p1'), { data: LIVE });
    answer(qk.project.scheduledTrigger('p1', held.id), { isError: true });
    expect(useSchedulingPauseNotice('p1', [held])).toEqual({ kind: 'hidden' });
    answer(qk.project.scheduledTrigger('p1', held.id), {});
    expect(useSchedulingPauseNotice('p1', [held])).toEqual({ kind: 'hidden' });
  });

  test('a removed row (read null) draws nothing; of two rows, only the one still there waits', () => {
    answer(qk.project.schedulingState('p1'), { data: LIVE });
    answer(qk.project.scheduledTrigger('p1', held.id), { data: null });
    expect(useSchedulingPauseNotice('p1', [held])).toEqual({ kind: 'hidden' });
    const other = { ...held, id: 'reminder.aaaaaaaaaaaa' };
    answer(qk.project.scheduledTrigger('p1', other.id), { data: row(other.id) });
    expect(useSchedulingPauseNotice('p1', [held, other])).toMatchObject({ kind: 'paused', pending: [other] });
  });

  test('the stored row exempt: the quiet line', () => {
    answer(qk.project.schedulingState('p1'), { data: LIVE });
    answer(qk.project.scheduledTrigger('p1', held.id), { data: row(held.id, { pause_exempt: true }) });
    expect(useSchedulingPauseNotice('p1', [held])).toEqual({ kind: 'exempt' });
  });
});
