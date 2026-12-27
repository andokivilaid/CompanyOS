/**
 * What the onboarding chat costs Kortix, over all new people together. The
 * total of the UTC day lives in one `platform_settings` row, so every API
 * process counts into the same number. At `DAILY_LIMIT_USD` the chat stops for
 * the day and new people get the usual setup.
 *
 * The line `DAILY_LIMIT_LINE` is logged once a day, by the call that crosses
 * the limit. It opens a Better Stack incident: the filter in
 * `infra/terraform/compliance-monitoring/onboarding-chat-alarm.tf` matches the
 * text, so change both together.
 */
import { platformSettings } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';

import { logger } from '../../../lib/logger';
import { db } from '../../../shared/db';
import type { ModelUsage } from './model';

export const DAILY_LIMIT_USD = 50;
export const DAILY_LIMIT_LINE = '[onboarding-chat] daily AI limit reached';
export const SPEND_KEY = 'onboarding_chat_spend';
/** One Google search through Serper, sent or not answered (`TOOL_PRICING.proxy_serper` before its markup). */
const SEARCH_USD = 0.001;

/** What one answer used. Filled while it runs, so a failed or stopped answer keeps its cost. */
export class Spend {
  readonly models: ModelUsage[] = [];
  searches = 0;
  readonly onUsage = (usage: ModelUsage): void => void this.models.push(usage);
  readonly onSearch = (): void => void this.searches++;
  get searchUsd(): number {
    return this.searches * SEARCH_USD;
  }
  get totalUsd(): number {
    return this.models.reduce((total, one) => total + one.costUsd, this.searchUsd);
  }
}

const today = sql`to_char(now() at time zone 'utc', 'YYYY-MM-DD')`;
/** The stored total when it is today's, else 0. */
const spentToday = sql<number>`case when ${platformSettings.value} ->> 'day' = ${today} then (${platformSettings.value} ->> 'usd')::float8 else 0 end`;

export async function dailyLimitReached(): Promise<boolean> {
  const [row] = await db.select({ usd: spentToday }).from(platformSettings).where(eq(platformSettings.key, SPEND_KEY));
  return Number(row?.usd ?? 0) >= DAILY_LIMIT_USD;
}

/** Add to the day's total. Concurrent calls serialize on the row, so exactly one of them crosses the limit. */
export async function addDailySpend(usd: number): Promise<void> {
  if (!(usd > 0)) return;
  const [row] = await db
    .insert(platformSettings)
    .values({ key: SPEND_KEY, value: sql`jsonb_build_object('day', ${today}, 'usd', ${usd}::float8)` })
    .onConflictDoUpdate({
      target: platformSettings.key,
      set: { value: sql`jsonb_build_object('day', ${today}, 'usd', ${spentToday} + ${usd}::float8)`, updatedAt: sql`now()` },
    })
    .returning({ usd: spentToday });
  const total = Number(row?.usd ?? 0);
  if (total >= DAILY_LIMIT_USD && total - usd < DAILY_LIMIT_USD) {
    logger.error(DAILY_LIMIT_LINE, { limit_usd: DAILY_LIMIT_USD, spent_usd: Number(total.toFixed(4)) });
  }
}
