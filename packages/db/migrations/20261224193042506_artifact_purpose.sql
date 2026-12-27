-- Migration: artifact_purpose
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Why an artifact exists when it is not Library work: `review` = made for a
-- review. Additive only: a nullable column with no default (a catalog-only
-- change, no rewrite). Null means a Library artifact, so no backfill. Code
-- from before this migration never reads the column. The check is NOT VALID
-- here, so adding it scans nothing while ACCESS EXCLUSIVE is held; the next
-- migration validates it.
ALTER TABLE "kortix"."artifacts" ADD COLUMN "purpose" varchar(16);--> statement-breakpoint
ALTER TABLE "kortix"."artifacts" ADD CONSTRAINT "artifacts_purpose_check" CHECK ("kortix"."artifacts"."purpose" is null or "kortix"."artifacts"."purpose" in ('review')) NOT VALID;
