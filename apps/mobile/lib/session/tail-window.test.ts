import { expect, test } from 'bun:test';
import { completedTurnId, hiddenTurns, needsOlderTurns, REVEAL_TURNS, revealFirstId, TAIL_TURNS, tailFirstId } from './tail-window';

const turns = (count: number, from = 0) => Array.from({ length: count }, (_, i) => ({ id: `t${from + i}` }));

test('a thread opens with its newest turns', () => {
  const all = turns(20);
  expect(hiddenTurns(all, tailFirstId(all))).toBe(20 - TAIL_TURNS);
  expect(hiddenTurns(turns(2), tailFirstId(turns(2)))).toBe(0);
  expect(tailFirstId([])).toBeNull();
});

test('older turns join until none are held back', () => {
  const all = turns(12);
  let first = tailFirstId(all);
  const hidden = [hiddenTurns(all, first)];
  for (let i = 0; i < 4; i++) {
    first = revealFirstId(all, first);
    hidden.push(hiddenTurns(all, first));
  }
  expect(hidden).toEqual([9, 9 - REVEAL_TURNS, 0, 0, 0]);
});

test('a new turn never hides one, and a trimmed first turn shows all', () => {
  const all = turns(10);
  const first = tailFirstId(all);
  expect(hiddenTurns(turns(11), first)).toBe(7);
  expect(hiddenTurns(turns(2, 100), first)).toBe(0);
});

test('older turns are asked for near the top only', () => {
  expect(needsOlderTurns({ above: 100, viewportHeight: 800 })).toBe(true);
  expect(needsOlderTurns({ above: 4200, viewportHeight: 800 })).toBe(false);
  expect(needsOlderTurns({ above: 0, viewportHeight: 0 })).toBe(false);
});

test('the older page completes the turn the loaded page cut in half', () => {
  const loaded = [{ id: 'half' }, ...turns(3, 10)];
  expect(completedTurnId(loaded, [...turns(5), { id: 'whole' }, ...turns(3, 10)])).toBe('whole');
  expect(completedTurnId([{ id: 'half' }], [...turns(5), { id: 'whole' }])).toBe('whole');
  // Whole already, a new turn at the end, or the oldest ones trimmed: nothing was completed.
  expect(completedTurnId(loaded, [...turns(5), ...loaded])).toBeNull();
  expect(completedTurnId(loaded, [...loaded, { id: 'new' }])).toBeNull();
  expect(completedTurnId(loaded, turns(3, 10))).toBeNull();
  expect(completedTurnId([], turns(3))).toBeNull();
});
