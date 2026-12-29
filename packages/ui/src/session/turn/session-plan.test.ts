import { expect, test } from 'bun:test';
import type { SessionLogBlock, SessionLogTurn } from '@kortix/sdk';

import { planOfTurns } from './session-plan';

const call = (steps: unknown, extra: object = {}) => ({ type: 'tool_call', id: 'b', call_id: 'c', name: 'update_plan', kind: 'other', input: { steps }, status: 'complete', ...extra }) as unknown as SessionLogBlock;
const turn = (...blocks: SessionLogBlock[]) => ({ blocks }) as Pick<SessionLogTurn, 'blocks'>;
const read = { title: 'Read the brief', status: 'completed' };
const write = { title: 'Write it', status: 'in_progress' };

test('the last plan call holds the plan, also when a later turn wrote none', () => {
  const plan = planOfTurns([turn(call([{ ...read, status: 'in_progress' }]), call([read, write])), turn()]);
  expect(plan.map((step) => [step.content, step.status])).toEqual([['Read the brief', 'completed'], ['Write it', 'in_progress']]);
});

test('a refused call, and one whose arguments still stream in, leave the plan before it', () => {
  for (const later of [call([write], { status: 'error' }), call([write], { result: { content: [], is_error: true } }), call(undefined, { status: 'pending' }), call([{}], { status: 'pending' })])
    expect(planOfTurns([turn(call([read]), later)]).map((step) => step.content)).toEqual(['Read the brief']);
  expect(planOfTurns([turn(call([write], { name: 'read' }))])).toEqual([]);
});
