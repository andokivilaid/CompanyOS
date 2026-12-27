/**
 * The shared base-tip check against a real PostgreSQL: concurrent requests of
 * one `(project, ref)` ask the upstream once per interval, every other request
 * reads the stored tip, a base move expires the row, and a failed check does
 * not stand. The upstream is a recorded fake.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { accounts, baseTipChecks, projects } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { dbBaseTipStore, expireBaseTips, publishBaseTipProof, sharedBaseTip, storedBaseTipProof } from './base-tip';

const TIP_A = 'a'.repeat(40);
const TIP_B = 'b'.repeat(40);
const INTERVAL_MS = 60_000;

let accountId: string;
let projectId: string;
let upstream: string;
let asks: number;
let clock: Date;
/** Resolves when the fake upstream is asked: the check has claimed its row by then. */
let asked: () => void = () => {};
let hold: Promise<void> | undefined;

const project = () => ({ projectId, repoUrl: 'https://example.test/r.git', defaultBranch: 'main', manifestPath: 'kortix.yaml', gitAuthToken: null });
const deps = {
  store: dbBaseTipStore,
  ask: async () => {
    asks += 1;
    const answer = upstream;
    asked();
    await hold;
    if (answer === 'down') throw new Error('upstream unreachable');
    return answer;
  },
  now: () => clock,
  intervalMs: () => INTERVAL_MS,
};
const tip = (ref = 'main') => sharedBaseTip(project(), ref, deps);

beforeEach(async () => {
  accountId = randomUUID();
  projectId = randomUUID();
  upstream = TIP_A;
  asks = 0;
  asked = () => {};
  hold = undefined;
  clock = new Date();
  await db.insert(accounts).values({ accountId, name: 'base tip test' });
  await db.insert(projects).values({ projectId, accountId, name: 'base tip test', repoUrl: 'https://example.test/r.git' });
});

afterEach(async () => {
  await db.delete(projects).where(eq(projects.projectId, projectId));
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
});

describe('sharedBaseTip', () => {
  test('one request asks the upstream; later requests in the interval read the stored tip', async () => {
    expect(await tip()).toBe(TIP_A);
    expect(asks).toBe(1);

    upstream = TIP_B;
    clock = new Date(clock.getTime() + INTERVAL_MS - 1);
    expect(await Promise.all([tip(), tip(), tip()])).toEqual([TIP_A, TIP_A, TIP_A]);
    expect(asks).toBe(1);

    // Past the interval exactly one of the concurrent requests asks again.
    clock = new Date(clock.getTime() + 2);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    asked = entered.resolve;
    hold = resume.promise;
    const checking = tip();
    await entered.promise;
    try {
      expect(await Promise.all([tip(), tip(), tip()])).toEqual([TIP_A, TIP_A, TIP_A]);
    } finally {
      resume.resolve();
      await checking;
      hold = undefined;
    }
    expect(asks).toBe(2);
    expect(await tip()).toBe(TIP_B);
    expect(asks).toBe(2);
  });

  test('a tip inside the interval is read without the project fence; one past it, or expired, is not', async () => {
    await tip();
    const held = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    // Another process holds the fence, as a base move does while it writes.
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`base-tips:${projectId}`}, 0))`);
      locked.resolve();
      await held.promise;
    });
    await locked.promise;
    let checked = false;
    let stale: Promise<string>;
    try {
      expect(await tip()).toBe(TIP_A);
      expect(asks).toBe(1);
      upstream = TIP_B;
      clock = new Date(clock.getTime() + INTERVAL_MS + 1);
      stale = tip().finally(() => (checked = true));
      await Bun.sleep(200);
      expect(checked).toBe(false);
    } finally {
      held.resolve();
      await holder;
    }
    expect(await stale).toBe(TIP_B);
    await expireBaseTips(projectId);
    expect(await tip()).toBe(TIP_B);
    expect(asks).toBe(3);
  });

  test('requests that arrive during the first check ask too: there is no tip to share yet', async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const first = sharedBaseTip(project(), 'main', { ...deps, ask: async () => {
      asks += 1; entered.resolve(); await resume.promise; return TIP_A;
    } });
    await entered.promise;
    try {
      expect(await tip()).toBe(TIP_A);
      expect(asks).toBe(2);
    } finally {
      resume.resolve();
      await first;
    }
    const [row] = await db.select().from(baseTipChecks).where(eq(baseTipChecks.projectId, projectId));
    expect(row!.tip).toBe(TIP_A);
  });

  test('each ref has its own row', async () => {
    await tip('main');
    await tip('release');
    expect(asks).toBe(2);
  });

  test('a base move expires every ref of the project: the next request asks', async () => {
    await tip('main');
    await tip('release');
    upstream = TIP_B;
    await expireBaseTips(projectId);
    expect(await tip('main')).toBe(TIP_B);
    expect(await tip('release')).toBe(TIP_B);
    expect(asks).toBe(4);
  });

  test('a move during a check keeps the row expired: the stale answer is not stored', async () => {
    // Expire while the check runs: after its claim, before its answer. A fixed
    // sleep raced the claim's write under load, and the move then landed first.
    const checking = new Promise<void>((resolve) => (asked = resolve));
    const resume = Promise.withResolvers<void>();
    hold = resume.promise;
    const first = tip();
    await checking;
    try {
      await expireBaseTips(projectId);
    } finally {
      resume.resolve();
      expect(await first).toBe(TIP_A);
      hold = undefined;
    }
    upstream = TIP_B;
    expect(await tip()).toBe(TIP_B);
    expect(asks).toBe(2);
  });

  test('the stored proof carries when its check asked; a re-check in flight keeps the old time; a base move clears it', async () => {
    expect(await storedBaseTipProof(projectId, 'main')).toBeNull();
    const firstAsked = clock;
    await tip();
    expect(await storedBaseTipProof(projectId, 'main')).toEqual({ tip: TIP_A, provenAt: firstAsked.getTime() });

    // The re-check claims the row: `checked_at` moves, the stored tip and its
    // proof time stay those of the first check until the answer lands.
    clock = new Date(clock.getTime() + INTERVAL_MS + 1);
    upstream = TIP_B;
    const checking = new Promise<void>((resolve) => (asked = resolve));
    const resume = Promise.withResolvers<void>();
    hold = resume.promise;
    const recheck = tip();
    await checking;
    try {
      expect(await storedBaseTipProof(projectId, 'main')).toEqual({ tip: TIP_A, provenAt: firstAsked.getTime() });
    } finally {
      resume.resolve();
      await recheck;
      hold = undefined;
    }
    expect(await storedBaseTipProof(projectId, 'main')).toEqual({ tip: TIP_B, provenAt: clock.getTime() });

    await expireBaseTips(projectId);
    expect(await storedBaseTipProof(projectId, 'main')).toBeNull();
  });

  test('explicit invalidation cannot share A while a new winner is held', async () => {
    await tip('release');
    const beforeMove = clock.getTime();
    await expireBaseTips(projectId);
    clock = new Date(Date.now() + 10);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const winner = sharedBaseTip(project(), 'release', {
      ...deps,
      ask: async () => { entered.resolve(); await resume.promise; return TIP_B; },
    });
    await entered.promise;
    try {
      expect(await storedBaseTipProof(projectId, 'release')).toBeNull();
      // A publisher that began before the move lands AFTER the new claim.
      await publishBaseTipProof(projectId, 'release', TIP_A, beforeMove);
      expect(await storedBaseTipProof(projectId, 'release')).toBeNull();
      upstream = TIP_B;
      expect(await tip('release')).toBe(TIP_B);
    } finally {
      resume.resolve();
      await winner;
    }
    expect((await storedBaseTipProof(projectId, 'release'))?.tip).toBe(TIP_B);
  });

  test('invalidation fences a previously absent ref while its first fresh claim is held', async () => {
    await tip('main');
    const beforeMove = clock.getTime();
    await expireBaseTips(projectId);
    clock = new Date(Date.now() + 10);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const winner = sharedBaseTip(project(), 'release', {
      ...deps,
      ask: async () => { entered.resolve(); await resume.promise; return TIP_B; },
    });
    await entered.promise;
    try {
      await publishBaseTipProof(projectId, 'release', TIP_A, beforeMove);
      upstream = TIP_B;
      expect(await tip('release')).toBe(TIP_B);
      expect(await storedBaseTipProof(projectId, 'release')).toBeNull();
    } finally {
      resume.resolve();
      await winner;
    }
    expect((await storedBaseTipProof(projectId, 'release'))?.tip).toBe(TIP_B);
  });

  test('a late first publisher cannot populate an absent ref after project invalidation', async () => {
    // No ref row exists, including the default branch.
    const beforeMove = clock.getTime();
    await expireBaseTips(projectId);
    await publishBaseTipProof(projectId, 'release', TIP_A, beforeMove);
    expect(await storedBaseTipProof(projectId, 'release')).toBeNull();
    upstream = TIP_B;
    clock = new Date(Date.now() + 10);
    expect(await tip('release')).toBe(TIP_B);
    expect((await storedBaseTipProof(projectId, 'release'))?.tip).toBe(TIP_B);
  });

  test('a fresh first publisher can populate an absent ref after project invalidation', async () => {
    await expireBaseTips(projectId);
    clock = new Date(Date.now() + 10);
    await publishBaseTipProof(projectId, 'release', TIP_B, clock.getTime());
    expect(await tip('release')).toBe(TIP_B);
    expect(asks).toBe(0);
    expect(await storedBaseTipProof(projectId, 'release')).toEqual({ tip: TIP_B, provenAt: clock.getTime() });
    expect(await storedBaseTipProof(projectId, 'main')).toBeNull();
  });

  test('a second invalidation fences work started after the first move on an absent ref', async () => {
    await expireBaseTips(projectId);
    const [fence] = await db.select().from(baseTipChecks).where(eq(baseTipChecks.projectId, projectId));
    expect(fence?.provenAt).toBeInstanceOf(Date);
    await expireBaseTips(projectId);
    await publishBaseTipProof(projectId, 'release', TIP_A, fence?.provenAt?.getTime() ?? 0);
    expect(await storedBaseTipProof(projectId, 'release')).toBeNull();
  });

  test('an old winner finishing after invalidation cannot overwrite the new proof', async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const old = sharedBaseTip(project(), 'release', {
      ...deps,
      ask: async () => { entered.resolve(); await resume.promise; return TIP_A; },
    });
    await entered.promise;
    try {
      await expireBaseTips(projectId);
      clock = new Date(Date.now() + 10);
      upstream = TIP_B;
      expect(await tip('release')).toBe(TIP_B);
    } finally {
      resume.resolve();
      await old;
    }
    expect((await storedBaseTipProof(projectId, 'release'))?.tip).toBe(TIP_B);
  });

  test('a post-move publisher can prove the new tip while a new claim is held', async () => {
    await tip('release');
    await expireBaseTips(projectId);
    clock = new Date(Date.now() + 10);
    await dbBaseTipStore.claim(projectId, 'release', clock, new Date(clock.getTime() - INTERVAL_MS));
    await publishBaseTipProof(projectId, 'release', TIP_B, clock.getTime() + 1);
    expect(await tip('release')).toBe(TIP_B);
    expect(asks).toBe(1);
    // The older claim must not replace that newer proof.
    await dbBaseTipStore.record(projectId, 'release', clock, TIP_A);
    expect((await storedBaseTipProof(projectId, 'release'))?.tip).toBe(TIP_B);
  });

  test('a reused claim timestamp cannot erase the invalidation fence', async () => {
    await tip('release');
    const oldClaim = clock;
    await expireBaseTips(projectId);
    await dbBaseTipStore.claim(projectId, 'release', oldClaim, new Date(1));
    await dbBaseTipStore.record(projectId, 'release', oldClaim, TIP_A);
    expect(await storedBaseTipProof(projectId, 'release')).toBeNull();
  });

  test('proving one branch after a move leaves other branches invalid', async () => {
    await tip('main');
    await tip('release');
    await expireBaseTips(projectId);
    clock = new Date(Date.now() + 10);
    upstream = TIP_B;
    expect(await tip('release')).toBe(TIP_B);
    expect(await storedBaseTipProof(projectId, 'main')).toBeNull();
    expect(await tip('main')).toBe(TIP_B);
    expect(asks).toBe(4);
  });

  test('a failed post-move check never exposes the invalidated tip', async () => {
    await tip('release');
    await expireBaseTips(projectId);
    clock = new Date(Date.now() + 10);
    upstream = 'down';
    await expect(tip('release')).rejects.toThrow('upstream unreachable');
    expect(await storedBaseTipProof(projectId, 'release')).toBeNull();
    upstream = TIP_B;
    expect(await tip('release')).toBe(TIP_B);
  });

  test('a failed check does not stand for the interval', async () => {
    await tip();
    clock = new Date(clock.getTime() + INTERVAL_MS + 1);
    upstream = 'down';
    await expect(tip()).rejects.toThrow('upstream unreachable');
    upstream = TIP_B;
    expect(await tip()).toBe(TIP_B);
    expect(asks).toBe(3);
  });
});

describe('publishBaseTipProof (a mirror fetch shares the tip it saw)', () => {
  const at = (offsetMs: number) => Date.now() + offsetMs;

  test('a first proof creates the row; the shared check in the interval then reads it without asking', async () => {
    const askedAt = at(-1_000);
    clock = new Date(askedAt + 5_000);
    await publishBaseTipProof(projectId, 'main', TIP_A, askedAt);

    expect(await storedBaseTipProof(projectId, 'main')).toEqual({ tip: TIP_A, provenAt: askedAt });
    expect(await tip()).toBe(TIP_A);
    expect(asks).toBe(0);
  });

  test('a newer proof replaces an older one; an older one never replaces a newer one', async () => {
    await publishBaseTipProof(projectId, 'main', TIP_A, at(-10_000));
    await publishBaseTipProof(projectId, 'main', TIP_B, at(-5_000));
    expect((await storedBaseTipProof(projectId, 'main'))?.tip).toBe(TIP_B);

    await publishBaseTipProof(projectId, 'main', TIP_A, at(-8_000));
    expect((await storedBaseTipProof(projectId, 'main'))?.tip).toBe(TIP_B);
  });

  test('an expired row stays expired: a base move still makes the next check ask', async () => {
    await publishBaseTipProof(projectId, 'main', TIP_A, at(-10_000));
    await expireBaseTips(projectId);
    // A fetch that started before the move lands after it.
    await publishBaseTipProof(projectId, 'main', TIP_A, at(-5_000));

    expect(await storedBaseTipProof(projectId, 'main')).toBeNull();
    upstream = TIP_B;
    expect(await tip()).toBe(TIP_B);
    expect(asks).toBe(1);
  });
});
