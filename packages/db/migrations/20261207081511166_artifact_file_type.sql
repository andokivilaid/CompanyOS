-- Migration: artifact_file_type
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- REVIEW THE GENERATED SQL BELOW. drizzle-kit writes it from the diff between
-- kortix.ts and the snapshot; it knows the target shape, not how to reach it
-- without downtime. Check the same list `migrate:create` prints:
--   [ ] Bare NOT NULL added to an existing populated table (needs a backfill first).
--   [ ] Plain CREATE INDEX / DROP INDEX on an EXISTING table -- move it to
--       `pnpm migrate:create <slug> --concurrent`; it blocks writes here.
--   [ ] New FK/constraint on an existing table -- add NOT VALID, VALIDATE after.
--   [ ] A DROP/RENAME/ALTER ... TYPE the generator proposed from a STALE
--       snapshot. Delete anything already applied by an earlier migration.
--   [ ] Any DROP/RENAME/ALTER ... TYPE/DROP NOT NULL needs the enforced line:
-- mixed-version-safe: the type check only widens (adds 'file'); code from before this migration never writes 'file', and the new code writes it only after this migration runs (migrations land before the rollout).
--   [ ] Any ALTER TYPE ... ADD VALUE needs:
-- enum-value-checked: <how you verified every env, including any faked baseline, has this value>

-- A third artifact type: `file`, a document Kortix opens in its file viewer
-- (.pptx, .xlsx, .csv, .pdf, .docx). The new check is NOT VALID here, so the
-- swap scans nothing while ACCESS EXCLUSIVE is held; the next migration
-- validates it. Every existing row is doc or html, so it passes.
ALTER TABLE "kortix"."artifacts" DROP CONSTRAINT "artifacts_type_check";--> statement-breakpoint
ALTER TABLE "kortix"."artifacts" ADD CONSTRAINT "artifacts_type_check" CHECK ("kortix"."artifacts"."type" in ('doc', 'html', 'file')) NOT VALID;
