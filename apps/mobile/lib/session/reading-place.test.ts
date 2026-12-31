import { beforeEach, expect, mock, test } from 'bun:test';

let tabs: Record<string, Record<string, unknown>> = {};
let writes = 0;
mock.module('@/stores/tab-store', () => ({
  useTabStore: {
    getState: () => ({
      tabStateById: tabs,
      setTabState: (id: string, state: Record<string, unknown>) => {
        writes++;
        tabs = { ...tabs, [id]: { ...tabs[id], ...state } };
      },
    }),
  },
}));
const { openFromEnd, placeOffset, saveReadingPlace } = await import('./reading-place');
const turns = [{ id: 'a' }, { id: 'b' }];

beforeEach(() => {
  tabs = {};
  writes = 0;
});

test('a thread opens where the reader left it, until a newer turn arrives', () => {
  expect(openFromEnd('s', turns)).toBe(0);
  saveReadingPlace('s', { fromEnd: 900, lastTurnId: 'b' });
  expect(openFromEnd('s', turns)).toBe(900);
  expect(openFromEnd('s', [...turns, { id: 'c' }])).toBe(0);
  expect(openFromEnd('s', [])).toBe(0);
});

test('a reader back at the end leaves no place, and a tiny move writes nothing', () => {
  saveReadingPlace('s', null);
  expect(writes).toBe(0);
  saveReadingPlace('s', { fromEnd: 900, lastTurnId: 'b' });
  saveReadingPlace('s', { fromEnd: 910, lastTurnId: 'b' });
  expect(writes).toBe(1);
  saveReadingPlace('s', null);
  expect(openFromEnd('s', turns)).toBe(0);
});

test('the place holds while older turns change the height above it', () => {
  expect(placeOffset(900, 5000, 800)).toBe(3300);
  expect(placeOffset(900, 9000, 800)).toBe(7300);
  expect(placeOffset(900, 1000, 800)).toBe(0);
});
