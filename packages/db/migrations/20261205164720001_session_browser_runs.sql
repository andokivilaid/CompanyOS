-- Migration: session_browser_runs
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
--
-- The session browser (apps/api/src/connectors/kortix-agent/browser/session.ts,
-- flag `session_browser`): a session's own cloud browser is a
-- `browser_account_runs` row with purpose `session`, no Browser account, and no
-- Platinum browser id while its create is in flight. The table is the one
-- 20261205112533837_browser_accounts created; it holds only Browser-connector
-- runs, written while the `browser_accounts` flag is on.
--
-- 1. DROP NOT NULL on two columns: catalog-only, no rewrite.
-- 2. Swap the purpose CHECK for one that also admits `session`, and add a
--    shape CHECK (a non-session run keeps both ids). Both NOT VALID here,
--    VALIDATE in 20261205164720002, so this takes only a brief lock.
-- 3. The partial unique index (one open session run per session) is
--    20261205164720003 (.concurrent.ts).
--
-- mixed-version-safe: every change only WIDENS what the table accepts. Old code writes purpose 'connect' or 'agent' with both ids set, which the old and the new constraints accept; old code never writes or reads a 'session' row, and it reads browser_account_id / platinum_browser_id only from rows it wrote itself.
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Deliberate (1 above): old code always writes both ids, so it never sees a NULL it did not write.
-- squawk-ignore ban-drop-not-null
ALTER TABLE "kortix"."browser_account_runs" ALTER COLUMN "browser_account_id" DROP NOT NULL;--> statement-breakpoint
-- squawk-ignore ban-drop-not-null
ALTER TABLE "kortix"."browser_account_runs" ALTER COLUMN "platinum_browser_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "kortix"."browser_account_runs" DROP CONSTRAINT "browser_account_runs_purpose_check";--> statement-breakpoint
ALTER TABLE "kortix"."browser_account_runs" ADD CONSTRAINT "browser_account_runs_purpose_check" CHECK ("kortix"."browser_account_runs"."purpose" IN ('connect', 'agent', 'session')) NOT VALID;--> statement-breakpoint
ALTER TABLE "kortix"."browser_account_runs" ADD CONSTRAINT "browser_account_runs_shape_check" CHECK (("kortix"."browser_account_runs"."purpose" = 'session') OR ("kortix"."browser_account_runs"."browser_account_id" IS NOT NULL AND "kortix"."browser_account_runs"."platinum_browser_id" IS NOT NULL)) NOT VALID;
