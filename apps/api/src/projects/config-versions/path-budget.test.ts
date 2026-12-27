/**
 * The per-process budget of paths that loads in flight hold: the count never
 * passes the ceiling; an ask that does not fit waits, first come first
 * served, until paths are given back or its signal aborts. A shared budget
 * gives each key (workspace) a share: one key's asks past it wait in its own
 * queue and never delay another key.
 */
import { expect, test } from 'bun:test';
import { PathBudget, SharedPathBudget } from './path-budget';

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

test('two loads over the budget: the second waits until the first gives its paths back; the two are never held at once', async () => {
  const budget = new PathBudget(100);
  const giveBackFirst = await budget.hold(60);
  let second: (() => void) | null = null;
  const asked = budget.hold(60).then((giveBack) => (second = giveBack));
  await flush();
  expect({ inUse: budget.inUse, waiting: budget.waiting, secondHeld: second !== null }).toEqual({ inUse: 60, waiting: 1, secondHeld: false });
  giveBackFirst();
  await asked;
  expect({ inUse: budget.inUse, waiting: budget.waiting, secondHeld: second !== null }).toEqual({ inUse: 60, waiting: 0, secondHeld: true });
  second!();
  // Giving back twice gives back once.
  second!();
  giveBackFirst();
  expect(budget.inUse).toBe(0);
});

test('a give-back grants only the asks that then fit: of two asks of 60 that wait, one is granted and the other still waits', async () => {
  const budget = new PathBudget(100);
  const giveBackFirst = await budget.hold(60);
  const granted: string[] = [];
  const b = budget.hold(60).then((giveBack) => (granted.push('b'), giveBack));
  const c = budget.hold(60).then((giveBack) => (granted.push('c'), giveBack));
  await flush();
  giveBackFirst();
  const giveBackB = await b;
  await flush();
  expect({ granted, inUse: budget.inUse, waiting: budget.waiting }).toEqual({ granted: ['b'], inUse: 60, waiting: 1 });
  giveBackB();
  const giveBackC = await c;
  expect({ granted, inUse: budget.inUse, waiting: budget.waiting }).toEqual({ granted: ['b', 'c'], inUse: 60, waiting: 0 });
  giveBackC();
  expect(budget.inUse).toBe(0);
});

test('first come, first served: a small ask behind a waiting large one waits too, and both are granted in order once they fit', async () => {
  const budget = new PathBudget(100);
  const giveBackFirst = await budget.hold(50);
  const granted: string[] = [];
  const large = budget.hold(80).then((giveBack) => (granted.push('large'), giveBack));
  const small = budget.hold(10).then((giveBack) => (granted.push('small'), giveBack));
  await flush();
  expect({ granted, waiting: budget.waiting, inUse: budget.inUse }).toEqual({ granted: [], waiting: 2, inUse: 50 });
  giveBackFirst();
  const [giveBackLarge, giveBackSmall] = await Promise.all([large, small]);
  expect({ granted, inUse: budget.inUse }).toEqual({ granted: ['large', 'small'], inUse: 90 });
  giveBackLarge();
  giveBackSmall();
  expect(budget.inUse).toBe(0);
});

test('a wait stops when its signal aborts: it rejects with the reason and leaves the queue, and an ask behind it that fits is granted', async () => {
  const budget = new PathBudget(100);
  const giveBackFirst = await budget.hold(50);
  const stop = new AbortController();
  const large = budget.hold(80, stop.signal);
  const small = budget.hold(10);
  await flush();
  expect(budget.waiting).toBe(2);
  stop.abort(new Error('deadline'));
  await expect(large).rejects.toThrow('deadline');
  // The aborted ask left the queue, and the small one behind it was granted at once (an ask left behind would block it for ever).
  expect({ waiting: budget.waiting, inUse: budget.inUse }).toEqual({ waiting: 0, inUse: 60 });
  const giveBackSmall = await small;
  giveBackSmall();
  giveBackFirst();
  expect(budget.inUse).toBe(0);
});

test('an ask over the ceiling could never fit: a RangeError at once, and it never waits; a signal that aborted already holds nothing', async () => {
  const budget = new PathBudget(100);
  const over = budget.hold(101);
  // Refused before the queue: an ask there would wait for ever, and so would an await of it.
  expect(budget.waiting).toBe(0);
  await expect(over).rejects.toThrow(RangeError);
  await expect(budget.hold(1, AbortSignal.abort(new Error('gone')))).rejects.toThrow('gone');
  expect({ inUse: budget.inUse, waiting: budget.waiting }).toEqual({ inUse: 0, waiting: 0 });
});

test('a shared budget of 100, 25 a key: key a holds its 25 and 3 more asks of 25 wait in its own queue; keys b, c and d each get 25 at once, and only a fifth key waits', async () => {
  const budget = new SharedPathBudget(100, 25);
  const giveBackA = await budget.hold('a', 25);
  const queued = [1, 2, 3].map(() => budget.hold('a', 25));
  await flush();
  expect({ inUse: budget.inUse, waiting: budget.waiting }).toEqual({ inUse: 25, waiting: 3 });
  // The 3 asks of a wait in a's queue: the asks of b, c and d pass them.
  const others = await Promise.all(['b', 'c', 'd'].map((key) => budget.hold(key, 25)));
  expect({ inUse: budget.inUse, waiting: budget.waiting }).toEqual({ inUse: 100, waiting: 3 });
  let fifth: (() => void) | null = null;
  const e = budget.hold('e', 1).then((giveBack) => (fifth = giveBack));
  await flush();
  expect({ fifthHeld: fifth !== null, waiting: budget.waiting }).toEqual({ fifthHeld: false, waiting: 4 });
  others[0]!();
  await e;
  fifth!();
  for (const giveBack of others.slice(1)) giveBack();
  // a's asks run one at a time, each once the one before gives its 25 back.
  giveBackA();
  for (const ask of queued) (await ask)();
  expect({ inUse: budget.inUse, waiting: budget.waiting }).toEqual({ inUse: 0, waiting: 0 });
});

test("a shared budget: a wait in a key's queue or in the shared one stops when its signal aborts and gives back what it held; an ask over the share is a RangeError", async () => {
  const budget = new SharedPathBudget(100, 60);
  const giveBackA = await budget.hold('a', 60);
  const stopOwn = new AbortController();
  const own = budget.hold('a', 10, stopOwn.signal);
  const giveBackB = await budget.hold('b', 30);
  const stopShared = new AbortController();
  // c's 20 fits its share but not the 10 left of the shared budget.
  const shared = budget.hold('c', 20, stopShared.signal);
  await flush();
  expect({ inUse: budget.inUse, waiting: budget.waiting }).toEqual({ inUse: 90, waiting: 2 });
  const stopped = Promise.allSettled([own, shared]);
  stopOwn.abort(new Error('deadline'));
  stopShared.abort(new Error('deadline'));
  expect((await stopped).map((r) => (r.status === 'rejected' ? (r.reason as Error).message : r.status))).toEqual(['deadline', 'deadline']);
  expect({ inUse: budget.inUse, waiting: budget.waiting }).toEqual({ inUse: 90, waiting: 0 });
  // c gave back its share: a new ask of c of 60 fits once a and b give theirs back.
  giveBackA();
  giveBackB();
  const giveBackC = await budget.hold('c', 60);
  giveBackC();
  await expect(budget.hold('c', 61)).rejects.toThrow(RangeError);
  expect({ inUse: budget.inUse, waiting: budget.waiting }).toEqual({ inUse: 0, waiting: 0 });
});
