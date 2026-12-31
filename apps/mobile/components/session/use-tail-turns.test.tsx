import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test';
import * as React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

Object.assign(globalThis, { __DEV__: false, IS_REACT_ACT_ENVIRONMENT: true });
mock.module('react-native', () => ({ Platform: { OS: 'android' } }));

const { useTailTurns } = await import('./use-tail-turns');

type Turn = { id: string };
const turnsOf = (from: number, to: number): Turn[] =>
  Array.from({ length: to - from }, (_, i) => ({ id: `turn${from + i}` }));

let tree: ReactTestRenderer;
let above: number;
let heldAt: number | null;
let tail: ReturnType<typeof useTailTurns<Turn>>;

function Host({ turns }: { turns: Turn[] }) {
  tail = useTailTurns({
    turns,
    sessionId: 'session',
    geometry: () => ({ above, viewportHeight: 800 }),
    onReveal: () => {
      heldAt = tail.hiddenCount;
    },
    onRevealed: () => {},
  });
  return null;
}

const show = (turns: Turn[]) =>
  act(() => {
    if (tree) tree.update(<Host turns={turns} />);
    else tree = create(<Host turns={turns} />);
  });
const wait = (ms: number) => {
  for (let passed = 0; passed < ms; passed += 50) act(() => {
    jest.advanceTimersByTime(50);
  });
};

beforeEach(() => {
  jest.useFakeTimers();
  above = 0;
  heldAt = null;
  tree = undefined as never;
});
afterEach(() => {
  act(() => tree.unmount());
  jest.useRealTimers();
});

test('a thread opens with its newest turns', () => {
  show(turnsOf(0, 30));
  expect(tail.listTurns.map(({ id }) => id)).toEqual(['turn27', 'turn28', 'turn29']);
});

test('the next older turns wait until the ones before stand above the reader', () => {
  show(turnsOf(0, 30));
  act(() => tail.reveal());
  // Android holds the row on screen only from the update before the one that adds rows.
  expect(heldAt).toBe(27);
  expect(tail.hiddenCount).toBe(27);
  wait(50);
  expect(tail.hiddenCount).toBe(22);
  // The list has not reported the new height yet: one more group would draw the wrong rows.
  wait(500);
  expect(tail.hiddenCount).toBe(22);
  above = 600;
  wait(150);
  expect(tail.hiddenCount).toBe(17);
  above = 1700;
  wait(1200);
  expect(tail.hiddenCount).toBe(17);
});

test('turns that never report a height do not stop the older ones', () => {
  show(turnsOf(0, 30));
  act(() => tail.reveal());
  wait(1100);
  expect(tail.hiddenCount).toBe(17);
});

test('a turn completed by an older page keeps its row', () => {
  show(turnsOf(10, 12));
  const key = tail.keyOf(tail.listTurns[0]);
  show([...turnsOf(0, 9), { id: 'turn9' }, { id: 'turn11' }]);
  expect(tail.listTurns[0].id).toBe('turn9');
  expect(tail.keyOf(tail.listTurns[0])).toBe(key);
});
