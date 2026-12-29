import { describe, expect, test } from 'bun:test';

import { readSpots, restoreSpot, spotOf, withSpot } from './reopen-scroll';

const spot = (key: string, at = 1) => ({ key, anchor: 'm1', offset: 0, at });
const box = (top: number, bottom = top + 100) => ({ getBoundingClientRect: () => ({ top, bottom }) });
const message = (key: string, top: number) => ({ ...box(top), getAttribute: (name: string) => (name === 'data-item-key' ? key : null) });

function chat(over: { scrollTop?: number; messages?: ReturnType<typeof message>[] } = {}) {
  return {
    ...box(50, 650),
    getAttribute: () => 'chat:s1',
    scrollHeight: 5000,
    clientHeight: 600,
    scrollTop: over.scrollTop ?? 1000,
    querySelectorAll: () => over.messages ?? [message('m1', -200), message('m2', 20), message('m3', 300)],
  } as unknown as HTMLElement;
}

describe('the place in a chat', () => {
  test('is the message at the top of the view and how far it is', () => {
    const list = chat();
    expect(spotOf(list, list, 9)).toEqual({ key: 'chat:s1', anchor: 'm2', offset: -30, at: 9 });
  });

  test('at its end there is nothing to remember', () => {
    const list = chat({ scrollTop: 4390 });
    expect(spotOf(list, list)).toBeNull();
  });

  test('comes back to the same line when the messages above changed height', () => {
    const list = chat({ scrollTop: 4400, messages: [message('m1', -900), message('m2', -400)] });
    expect(restoreSpot(list, { key: 'chat:s1', anchor: 'm2', offset: -30, at: 0 })).toBe(true);
    // m2 stood at -400, the view starts at 50, and it belongs 30 above it.
    expect(list.scrollTop).toBe(4400 - 420);
  });

  test('waits for a message that has not loaded', () => {
    expect(restoreSpot(chat({ messages: [] }), spot('chat:s1'))).toBe(false);
  });
});

test('keeps the newest places, one per surface, and drops old or broken ones', () => {
  expect(withSpot([spot('a'), spot('b')], 'b', spot('b', 2)).map((one) => [one.key, one.at])).toEqual([['b', 2], ['a', 1]]);
  expect(withSpot([spot('a')], 'a', null)).toEqual([]);
  expect(withSpot(Array.from({ length: 30 }, (_, i) => spot(`k${i}`)), 'new', spot('new'))).toHaveLength(30);
  const now = 10 * 24 * 60 * 60_000;
  const saved = JSON.stringify([spot('old', 1), spot('fresh', now - 1000), { key: 4 }]);
  expect(readSpots({ getItem: () => saved }, now).map((one) => one.key)).toEqual(['fresh']);
  expect(readSpots({ getItem: () => '{' })).toEqual([]);
});
