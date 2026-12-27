// The onboarding chat's daily total against a real PostgreSQL: concurrent
// answers add up in one row, the limit is announced once, and a new day starts at 0.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { platformSettings } from '@kortix/db';
import { eq } from 'drizzle-orm';

const confirmed = Boolean(
  process.env.TEST_DATABASE_URL &&
    process.env.KORTIX_TEST_DB_CONFIRM === 'I_UNDERSTAND_THIS_DELETES_TEST_DATA' &&
    process.env.INTERNAL_KORTIX_ENV !== 'prod',
);
const withDb = confirmed ? describe : describe.skip;

const { db } = await import('../../../shared/db');
const { logger } = await import('../../../lib/logger');
const { addDailySpend, DAILY_LIMIT_LINE, DAILY_LIMIT_USD, dailyLimitReached, SPEND_KEY } = await import('./spend');

withDb('the onboarding chat daily limit', () => {
  const clear = () => db.delete(platformSettings).where(eq(platformSettings.key, SPEND_KEY));
  let alerts: ReturnType<typeof spyOn>;
  beforeEach(async () => {
    await clear();
    alerts = spyOn(logger, 'error').mockImplementation(() => {});
  });
  afterEach(async () => {
    alerts.mockRestore();
    await clear();
  });

  test('concurrent answers add up, and exactly one announces the limit', async () => {
    expect(await dailyLimitReached()).toBe(false);
    await Promise.all(Array.from({ length: 19 }, () => addDailySpend(DAILY_LIMIT_USD / 20)));
    expect(await dailyLimitReached()).toBe(false);
    expect(alerts).toHaveBeenCalledTimes(0);
    await Promise.all(Array.from({ length: 5 }, () => addDailySpend(DAILY_LIMIT_USD / 20)));
    expect(await dailyLimitReached()).toBe(true);
    expect(alerts).toHaveBeenCalledTimes(1);
    expect(alerts.mock.calls[0]![0]).toBe(DAILY_LIMIT_LINE);
  });

  test('a new UTC day starts at 0 and announces its own limit', async () => {
    await db.insert(platformSettings).values({ key: SPEND_KEY, value: { day: '2020-01-01', usd: 999 } });
    expect(await dailyLimitReached()).toBe(false);
    await addDailySpend(0.01);
    expect(await dailyLimitReached()).toBe(false);
    await addDailySpend(DAILY_LIMIT_USD);
    expect(alerts).toHaveBeenCalledTimes(1);
  });
});
