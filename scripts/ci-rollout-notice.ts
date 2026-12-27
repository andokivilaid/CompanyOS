#!/usr/bin/env bun
/**
 * Raise or lower the Deploy Prod rollout notice.
 *
 *   bun scripts/ci-rollout-notice.ts on <version>   raise it when the roll starts
 *   bun scripts/ci-rollout-notice.ts off            lower it when the run ends
 *
 * It writes the `maintenance_config` row of `kortix.platform_settings` with the
 * database credential Deploy Prod already reads for its migrations
 * (`kortix-prod-env:DATABASE_URL`). It calls no API route: the admin write
 * `PUT /v1/system/maintenance` accepts only a person who passed TOTP (#13938),
 * and CI is not a person (KRTX-5520). The API serves the new row within its
 * 30 s cache; the web app copies it to Edge Config on its next reconcile
 * (at most once a minute per instance).
 *
 * Each command is one conditional statement, so it never overwrites a notice
 * that a person set, and no read-then-write race exists:
 *   on   writes the notice only when no notice is up, or when the notice up is
 *        an earlier rollout notice.
 *   off  clears the notice only while it is still the rollout notice.
 *
 * Exit codes: 0 = written, or left alone on purpose; 1 = database error after
 * every attempt; 2 = usage error. Deploy Prod runs it with continue-on-error.
 * A rollout notice that is never lowered expires at read time
 * (ROLLOUT_NOTICE_MAX_AGE_MS in packages/shared/src/rollout-notice.ts).
 *
 * Env:
 *   DATABASE_URL                 required
 *   ROLLOUT_NOTICE_RETRY_BASE_MS optional, default 5000: attempt n waits n × base
 */
import { SQL } from 'bun';
import { requiresTls, supabaseTls } from '../packages/db/src/tls';
import { ROLLOUT_NOTICE_TITLE } from '../packages/shared/src/rollout-notice';

/** The row the API reads (MAINTENANCE_KEY in apps/api/src/platform/services/maintenance-setting.ts). */
const SETTING_KEY = 'maintenance_config';
const ATTEMPTS = 4;

interface Notice {
  level: string;
  title: string;
  message: string;
  startTime: null;
  endTime: null;
  statusUrl: null;
  affectedServices: string[];
  updatedAt: string;
}

function notice(level: string, title: string, message: string): Notice {
  return {
    level,
    title,
    message,
    startTime: null,
    endTime: null,
    statusUrl: null,
    affectedServices: [],
    updatedAt: new Date().toISOString(),
  };
}

function connect(url: string): SQL {
  return new SQL({
    url,
    max: 1,
    connectionTimeout: 15,
    idleTimeout: 5,
    // The prod URL may point at the transaction pooler, which has no prepared statements.
    prepare: false,
    ...(requiresTls(url) ? { tls: supabaseTls() } : {}),
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function withDatabase<T>(url: string, run: (sql: SQL) => Promise<T>): Promise<T> {
  const baseMs = Number(process.env.ROLLOUT_NOTICE_RETRY_BASE_MS ?? 5_000);
  for (let attempt = 1; ; attempt++) {
    const sql = connect(url);
    try {
      return await run(sql);
    } catch (error) {
      if (attempt >= ATTEMPTS) throw error;
      console.log(`::warning::Rollout notice attempt ${attempt}/${ATTEMPTS} failed: ${errorText(error)}`);
      await Bun.sleep(attempt * baseMs);
    } finally {
      await sql.close().catch(() => {});
    }
  }
}

async function currentNotice(sql: SQL): Promise<string> {
  const [row] = await sql`
    SELECT value->>'level' AS level, value->>'title' AS title
    FROM kortix.platform_settings
    WHERE key = ${SETTING_KEY}`;
  return `level=${row?.level ?? 'none'}, title="${row?.title ?? ''}"`;
}

async function raise(sql: SQL, version: string): Promise<string> {
  const message = `Deploying ${version || 'a new version'} — Kortix may be briefly unavailable.`;
  const written = await sql`
    INSERT INTO kortix.platform_settings AS s (key, value, updated_at)
    VALUES (${SETTING_KEY}, ${JSON.stringify(notice('critical', ROLLOUT_NOTICE_TITLE, message))}::text::jsonb, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
    WHERE coalesce(s.value->>'level', 'none') = 'none'
       OR (s.value->>'level' = 'critical' AND s.value->>'title' = ${ROLLOUT_NOTICE_TITLE})
    RETURNING s.key`;
  if (written.length > 0) return `Rollout notice raised: "${message}"`;
  return `A notice set by a person is up (${await currentNotice(sql)}): left in place, no rollout notice.`;
}

async function lower(sql: SQL): Promise<string> {
  const written = await sql`
    UPDATE kortix.platform_settings
    SET value = ${JSON.stringify(notice('none', '', ''))}::text::jsonb, updated_at = now()
    WHERE key = ${SETTING_KEY}
      AND value->>'level' = 'critical'
      AND value->>'title' = ${ROLLOUT_NOTICE_TITLE}
    RETURNING key`;
  if (written.length > 0) return 'Rollout notice lowered.';
  return `The notice up is not the rollout notice (${await currentNotice(sql)}): left in place.`;
}

async function main(): Promise<number> {
  const [command, version = ''] = process.argv.slice(2);
  if (command !== 'on' && command !== 'off') {
    console.error('usage: bun scripts/ci-rollout-notice.ts on <version> | off');
    return 2;
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('::error::DATABASE_URL is not set.');
    return 2;
  }
  try {
    console.log(await withDatabase(url, (sql) => (command === 'on' ? raise(sql, version) : lower(sql))));
    return 0;
  } catch (error) {
    const consequence =
      command === 'on' ? 'No rollout notice is shown.' : 'The rollout notice stays up until it expires.';
    console.error(`::error::Rollout notice ${command} failed after ${ATTEMPTS} attempts: ${errorText(error)}. ${consequence}`);
    return 1;
  }
}

process.exit(await main());
