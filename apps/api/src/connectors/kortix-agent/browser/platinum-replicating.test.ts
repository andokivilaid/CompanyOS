/**
 * createBrowser (./platinum.ts) while Platinum copies the browser template to the
 * region (its first create there): `409 template_not_resident` with
 * `state: replicating` and Retry-After is asked again, the same create and key,
 * until it lands; `state: failed` fails at once; past the budget the 409 goes to
 * the caller, which answers "starting" and asks again later.
 */
import { afterAll, beforeEach, expect, test } from 'bun:test';

Object.assign(process.env, { PLATINUM_API_KEY: 'pt_test_replicating', PLATINUM_API_URL: 'https://platinum.invalid' });
const platinum = await import('./platinum');

let answers: Array<() => Response> = [];
const keys: Array<string | null> = [];
const waits: number[] = [];

const replicatingAnswer = () =>
  Response.json(
    { error: 'template tpl_x is being copied to region us-east', code: 'template_not_resident', state: 'replicating', retry_after_s: 15 },
    { status: 409, headers: { 'Retry-After': '7' } },
  );
const created = () => Response.json({ id: 'brw_1', status: 'running', cdp_url: 'wss://cdp.invalid/brw_1' }, { status: 201 });

platinum.setPlatinumBrowsersFetchForTests(async (_url, init) => {
  keys.push(new Headers(init?.headers).get('Idempotency-Key'));
  const next = answers.shift();
  if (!next) throw new Error('no answer scripted');
  return next();
});
platinum.setPlatinumSleepForTests(async (ms) => {
  waits.push(ms);
});

afterAll(() => {
  platinum.setPlatinumBrowsersFetchForTests(null);
  platinum.setPlatinumSleepForTests(null);
});

beforeEach(() => {
  answers = [];
  keys.length = 0;
  waits.length = 0;
});

const create = (replicatingBudgetMs?: number) =>
  platinum.createBrowser({ profileId: null, fields: { region: 'us-east' }, maxDurationMinutes: 60, metadata: {}, idempotencyKey: 'key-1', waitMs: 1_000, replicatingBudgetMs });

test('replicating, replicating, created: the same create is asked again after Retry-After, then answers the browser', async () => {
  answers = [replicatingAnswer, replicatingAnswer, created];
  expect(await create()).toMatchObject({ id: 'brw_1', status: 'running' });
  expect(keys).toEqual(['key-1', 'key-1', 'key-1']);
  expect(waits).toEqual([7_000, 7_000]);
});

test('a 409 that carries no state but says the template is being copied counts as replicating (15 s wait)', async () => {
  answers = [
    () => Response.json({ error: "template tpl_x is being copied to region 'us-east' — retry shortly", code: 'template_not_resident' }, { status: 409 }),
    created,
  ];
  expect(await create()).toMatchObject({ id: 'brw_1' });
  expect(waits).toEqual([15_000]);
});

test('a failed copy is a failure at once, never retried', async () => {
  answers = [() => Response.json({ error: 'copy failed', code: 'template_not_resident', state: 'failed' }, { status: 409 })];
  const error = await create().catch((e) => e);
  expect(error).toMatchObject({ status: 409, code: 'template_not_resident', details: { state: 'failed' } });
  expect(platinum.replicating(error)).toBe(false);
  expect(platinum.stillStarting(error)).toBe(false);
  expect(keys).toHaveLength(1);
});

test('budget 0 answers the replicating 409 at once: the caller reports starting and asks again later', async () => {
  answers = [replicatingAnswer];
  const error = await create(0).catch((e) => e);
  expect(platinum.replicating(error)).toBe(true);
  expect(platinum.stillStarting(error)).toBe(true);
  expect(error.details.retryAfterS).toBe(7);
  expect(waits).toEqual([]);
});

test('the budget bounds the asking: past it the 409 goes to the caller', async () => {
  answers = Array.from({ length: 20 }, () => replicatingAnswer);
  const error = await create(10_000).catch((e) => e);
  expect(platinum.replicating(error)).toBe(true);
  // 7 s fits a 10 s budget once; a second wait would pass it (the clock barely moves under the fake sleep).
  expect(waits).toEqual([7_000]);
  expect(keys).toHaveLength(2);
});
