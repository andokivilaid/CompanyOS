-- Migration: trigger_pause_exempt
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- "Run just this one" (trigger pause UX): a schedule row with
-- `pause_exempt_at` set fires although its project or account pauses every
-- trigger; `pause_exempt_by` is the person who set it. Additive: two nullable
-- columns with no default, a catalog-only change on project_trigger_runtime.
-- Old code never reads them, so a row it writes stays not exempt.

ALTER TABLE "kortix"."project_trigger_runtime" ADD COLUMN IF NOT EXISTS "pause_exempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "kortix"."project_trigger_runtime" ADD COLUMN IF NOT EXISTS "pause_exempt_by" uuid;