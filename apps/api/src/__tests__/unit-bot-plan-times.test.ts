import { expect, test } from 'bun:test';

import { withStepTimes } from '../projects/lib/agent-bots/plan-times';

const T1 = new Date('2026-01-01T10:00:00.000Z');
const T2 = new Date('2026-01-01T10:01:30.000Z');
const T3 = new Date('2026-01-01T10:05:00.000Z');

test('a step keeps its start and its end while the plan is sent again', () => {
  const first = withStepTimes([], [{ title: 'Read', status: 'in_progress' }, { title: 'Write', status: 'pending' }], T1);
  expect(first).toEqual([{ title: 'Read', status: 'in_progress', started_at: T1.toISOString() }, { title: 'Write', status: 'pending' }]);
  const second = withStepTimes(first, [{ title: 'Read', status: 'completed' }, { title: 'Write', status: 'in_progress' }], T2);
  expect(second).toEqual([
    { title: 'Read', status: 'completed', started_at: T1.toISOString(), finished_at: T2.toISOString() },
    { title: 'Write', status: 'in_progress', started_at: T2.toISOString() },
  ]);
  // Sent again unchanged: no time moves.
  expect(withStepTimes(second, second, T3)).toEqual(second);
});

test('a step first seen done has no start; one reopened starts where it did', () => {
  expect(withStepTimes([], [{ title: 'Read', status: 'completed' }], T1)).toEqual([{ title: 'Read', status: 'completed', finished_at: T1.toISOString() }]);
  const done = withStepTimes([{ title: 'Read', status: 'in_progress', started_at: T1.toISOString() }], [{ title: 'Read', status: 'completed' }], T2);
  expect(withStepTimes(done, [{ title: 'Read', status: 'in_progress' }], T3)).toEqual([{ title: 'Read', status: 'in_progress', started_at: T1.toISOString() }]);
});
