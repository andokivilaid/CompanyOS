-- Migration: config_git_export_pause
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- A person pauses the git export of a workspace's config volume (Config
-- Volume Plan P7.2): the export job (worker/jobs/config-git-export.ts) never
-- looks at a row with `paused_at` set, and resuming clears it. Expand-only:
-- two nullable columns with no default on a table the P7.1 migration made,
-- a catalog-only change under a brief ACCESS EXCLUSIVE lock, bounded by
-- lock_timeout. No backfill: every row runs, as before. Old code never reads
-- the columns. Rollback: a forward migration that drops them (a paused
-- export then runs again).

ALTER TABLE "kortix"."config_git_exports" ADD COLUMN "paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "kortix"."config_git_exports" ADD COLUMN "paused_by" uuid;
