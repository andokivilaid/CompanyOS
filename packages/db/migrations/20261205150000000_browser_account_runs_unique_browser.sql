-- Migration: browser_account_runs_unique_browser
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
--
-- One run per Platinum browser id, so one compute window and one charge however
-- many callers record the same browser at once (accounts.ts recordBrowserRun is
-- an upsert on this index). `browser_account_runs` is empty until the
-- `browser_accounts` flag is on, so the non-concurrent build holds its lock for
-- no rows. The plain index it replaces had the same column.
set lock_timeout = '2s';
set statement_timeout = '30s';

-- squawk-ignore require-concurrent-index-creation
CREATE UNIQUE INDEX "browser_account_runs_browser_uniq" ON "kortix"."browser_account_runs" USING btree ("platinum_browser_id");--> statement-breakpoint
-- mixed-version-safe: the dropped index was a plain (non-unique) one on the same column, so no old code upserts against it; the table is empty until the browser_accounts flag is on.
-- squawk-ignore require-concurrent-index-deletion
DROP INDEX "kortix"."browser_account_runs_browser_idx";
